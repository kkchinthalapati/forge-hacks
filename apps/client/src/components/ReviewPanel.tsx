import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentSession,
  AnchoredComment,
  CheckStatus,
  GitDiffResult,
  GitReview,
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
  CheckCircle2,
  ChevronRight,
  CircleDashed,
  FileDiff,
  FolderGit2,
  GitBranch,
  GitMerge,
  History,
  ListChecks,
  Lock,
  MinusCircle,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { api } from '../lib/api.ts';
import {
  checkStatusMeta,
  duration,
  isSimulatorProvider,
  relativeTime,
  taskStatusMeta,
  truncateHash,
  verificationOverallMeta,
} from '../lib/status.ts';
import { DiffView } from './DiffView.tsx';
import { EvidenceButton } from './EvidenceButton.tsx';
import { MissionReviewTimeline } from './MissionReviewTimeline.tsx';
import { PreviewPanel } from './PreviewPanel.tsx';
import { ScopedFileBrowser } from './ScopedFileBrowser.tsx';
import { Badge, Button, Dot, EmptyState, Segmented, SimulatorBadge, Spinner, StatusBadge, WorktreeNotice, cx } from './ui.tsx';

interface ReviewPanelProps {
  projectId: string;
  mission?: Mission | null;
  tasks: Task[];
  providers?: ProviderInfo[];
  sessions?: AgentSession[];
  verifications: VerificationReport[];
  comments: AnchoredComment[];
  handoffs?: HandoffRecord[];
  liveVerification: Record<string, Array<{ checkName: string; status: CheckStatus | 'running' }>>;
  selectedTaskId: string | null;
  isViewer: boolean;
  onSelectTask: (id: string) => void;
  onCommentAdded: (comment: AnchoredComment) => void;
  onCommentUpdated: (comment: AnchoredComment) => void;
  onRefresh?: () => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}

const GROUPS: Array<{ key: string; label: string; match: (t: Task) => boolean }> = [
  { key: 'ready', label: 'Ready to review', match: (t) => t.status === 'review' },
  { key: 'attention', label: 'Needs attention', match: (t) => t.status === 'failed' || t.status === 'blocked' },
  { key: 'progress', label: 'In progress', match: (t) => ['running', 'verifying', 'repair', 'queued'].includes(t.status) },
  { key: 'merged', label: 'Merged', match: (t) => t.status === 'done' },
  { key: 'other', label: 'Other', match: (t) => t.status === 'cancelled' },
];

export const ReviewPanel: React.FC<ReviewPanelProps> = ({
  projectId,
  mission = null,
  tasks,
  providers = [],
  sessions = [],
  verifications,
  comments,
  handoffs = [],
  liveVerification,
  selectedTaskId,
  isViewer,
  onSelectTask,
  onCommentAdded,
  onCommentUpdated,
  onRefresh,
  notify,
}) => {
  const [panelView, setPanelView] = useState<'diff' | 'files' | 'preview' | 'timeline'>('diff');
  const [previews, setPreviews] = useState<PreviewSession[]>([]);
  const reviewable = useMemo(() => tasks.filter((t) => Boolean(t.worktreeName)), [tasks]);

  useEffect(() => {
    let cancelled = false;
    api
      .listPreviews()
      .then((list) => {
        if (!cancelled && Array.isArray(list)) setPreviews(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectId, selectedTaskId]);

  const previewByTask = useMemo(() => {
    const map = new Map<string, PreviewSession>();
    for (const p of previews) map.set(p.taskId, p);
    return map;
  }, [previews]);
  const groups = useMemo(
    () => GROUPS.map((g) => ({ ...g, tasks: reviewable.filter(g.match) })).filter((g) => g.tasks.length),
    [reviewable],
  );
  const fallback = groups[0]?.tasks[0] ?? null;
  const activeTask = reviewable.find((t) => t.id === selectedTaskId) ?? fallback;

  if (!reviewable.length) {
    return (
      <div className="mx-auto mt-8 flex max-w-2xl flex-col gap-4">
        <EmptyState
          icon={<FileDiff className="h-6 w-6" />}
          title="Nothing to review yet"
          body="Once an agent finishes a task in its worktree, FORGE verifies it independently and it shows up here with its diff, snapshot digest, and sign-off controls."
        />
        {mission && tasks.length > 0 && (
          <div className="flex justify-center">
            <Button variant="secondary" icon={<ListChecks className="h-3.5 w-3.5" />} onClick={() => setPanelView('timeline')}>
              Inspect mission timeline
            </Button>
          </div>
        )}
        {panelView === 'timeline' && mission && (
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
            onRefresh={onRefresh}
            notify={notify}
          />
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 max-md:h-auto max-md:shrink-0">
      {/* Top mode switcher */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <Segmented
          label="Review surface"
          value={panelView}
          onChange={setPanelView}
          options={[
            { value: 'diff', label: 'Diff & checks' },
            { value: 'files', label: 'Scoped files' },
            { value: 'preview', label: 'Preview' },
            { value: 'timeline', label: 'Mission timeline' },
          ]}
        />
        <div className="flex flex-wrap items-center gap-3">
          <span className="hidden text-[13px] text-fg-subtle xl:inline">You can only merge the exact files that were checked.</span>
          {mission && <EvidenceButton size="sm" missionId={mission.id} onError={(m) => notify('err', m)} />}
        </div>
      </div>

      {panelView === 'timeline' && mission ? (
        <div className="min-h-0 flex-1 overflow-y-auto pr-1">
          <MissionReviewTimeline
            mission={mission}
            tasks={tasks}
            providers={providers}
            sessions={sessions}
            verifications={verifications}
            comments={comments}
            handoffs={handoffs}
            previews={previews}
            isViewer={isViewer}
            onSelectTask={(id) => {
              onSelectTask(id);
              setPanelView('diff');
            }}
            onOpenPreview={(id) => {
              onSelectTask(id);
              setPanelView('preview');
            }}
            onRefresh={onRefresh}
            notify={notify}
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 gap-4 max-md:h-auto max-md:shrink-0 max-md:flex-col">
          <nav aria-label="Tasks to review" className="flex w-[212px] shrink-0 flex-col gap-4 overflow-y-auto max-md:w-full 2xl:w-[248px]">
            {groups.map((g) => (
              <div key={g.key}>
                <h3 className="mb-1 px-2 text-[13px] font-semibold text-fg">
                  {g.label} <span className="ml-1 tabular-nums">{g.tasks.length}</span>
                </h3>
                <ul>
                  {g.tasks.map((t) => {
                    const meta = taskStatusMeta(t.status);
                    const sel = activeTask?.id === t.id;
                    const taskReport =
                      verifications.find((v) => v.id === t.latestVerificationId) ??
                      verifications.find((v) => v.taskId === t.id) ??
                      null;
                    const isStale = Boolean(t.verificationStale || taskReport?.stale);
                    const isSim = isSimulatorProvider(t.providerId, providers);
                    const taskPreview = previewByTask.get(t.id);
                    const previewActive = taskPreview?.status === 'running' || taskPreview?.status === 'starting';
                    return (
                      <li key={t.id}>
                        <button
                          type="button"
                          onClick={() => onSelectTask(t.id)}
                          aria-current={sel ? 'true' : undefined}
                          className={cx(
                            'flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left text-[13.5px] transition-colors',
                            sel ? 'bg-hover font-semibold text-fg' : 'text-fg-muted hover:bg-raised hover:text-fg',
                          )}
                        >
                          <span className="flex items-center gap-2">
                            <Dot tone={isStale ? 'bad' : meta.tone} live={meta.live} />
                            <span className="truncate">{t.title}</span>
                          </span>
                          {(isStale || isSim || t.manualApprovalRequired || previewActive) && (
                            <span className="flex flex-wrap gap-1.5 pl-3.5 text-[11px]">
                              {isStale && <span className="text-bad">stale</span>}
                              {t.manualApprovalRequired && !taskReport?.manualSignedOffAt && (
                                <span className="text-needs">sign-off</span>
                              )}
                              {previewActive && (
                                <span className={taskPreview?.stale ? 'text-bad' : 'text-run'}>
                                  {taskPreview?.stale ? 'preview stale' : 'preview live'}
                                </span>
                              )}
                              {isSim && <span className="text-warn">simulated</span>}
                            </span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </nav>

          {activeTask && panelView === 'preview' ? (
            <PreviewPanel
              key={activeTask.id}
              task={activeTask}
              isViewer={isViewer}
              onRefresh={onRefresh}
              notify={notify}
            />
          ) : activeTask && panelView === 'files' ? (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
              <div className="flex items-center gap-2 text-[13px] text-fg-subtle">
                <FolderGit2 className="h-3.5 w-3.5 text-fg-faint" />
                <span className="font-medium text-fg">{activeTask.title}</span>
                {isSimulatorProvider(activeTask.providerId, providers) && <SimulatorBadge />}
                <span className="mono text-[12px] text-fg-faint">
                  owned: {activeTask.ownedPaths.join(', ') || 'none'}
                </span>
              </div>
              <ScopedFileBrowser projectId={projectId} taskId={activeTask.id} ownedPaths={activeTask.ownedPaths} />
            </div>
          ) : (
            activeTask && (
              <TaskReview
                key={activeTask.id}
                projectId={projectId}
                task={activeTask}
                providers={providers}
                taskReports={verifications
                  .filter((v) => v.taskId === activeTask.id)
                  .sort((a, b) => b.completedAt - a.completedAt)}
                comments={comments.filter((c) => c.targetType === 'diff-line' && (!c.taskId || c.taskId === activeTask.id))}
                liveChecks={liveVerification[activeTask.id] ?? []}
                isViewer={isViewer}
                report={
                  verifications.find((v) => v.id === activeTask.latestVerificationId) ??
                  verifications.find((v) => v.taskId === activeTask.id) ??
                  null
                }
                onCommentAdded={onCommentAdded}
                onCommentUpdated={onCommentUpdated}
                onRefresh={onRefresh}
                notify={notify}
                onMerged={() => {
                  const next = reviewable.find((t) => t.status === 'review' && t.id !== activeTask.id);
                  if (next) onSelectTask(next.id);
                }}
              />
            )
          )}
        </div>
      )}
    </div>
  );
};

/* ---------------------------------------------------------------- */

const TaskReview: React.FC<{
  projectId: string;
  task: Task;
  providers: ProviderInfo[];
  taskReports: VerificationReport[];
  comments: AnchoredComment[];
  liveChecks: Array<{ checkName: string; status: CheckStatus | 'running' }>;
  isViewer: boolean;
  report: VerificationReport | null;
  onCommentAdded: (comment: AnchoredComment) => void;
  onCommentUpdated: (comment: AnchoredComment) => void;
  onRefresh?: () => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
  onMerged: () => void;
}> = ({
  projectId,
  task,
  providers,
  taskReports,
  comments,
  liveChecks,
  isViewer,
  report,
  onCommentAdded,
  onCommentUpdated,
  onRefresh,
  notify,
  onMerged,
}) => {
  const [review, setReview] = useState<GitReview | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [diff, setDiff] = useState<GitDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffMode, setDiffMode] = useState<'unified' | 'split'>('unified');
  const [loading, setLoading] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [commitMsg, setCommitMsg] = useState(`merge(forge): ${task.title}`);
  const [verifying, setVerifying] = useState(false);
  const [merging, setMerging] = useState(false);
  const [showSignOff, setShowSignOff] = useState(false);
  const [signOffNote, setSignOffNote] = useState('');
  const [waivedIds, setWaivedIds] = useState<string[]>([]);
  const [signingOff, setSigningOff] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .reviewTask(task.id)
      .then((res) => {
        if (cancelled) return;
        setReview(res);
        setReviewError(null);
        setSelectedFile((prev) => (prev && res.files.some((f) => f.path === prev) ? prev : res.files[0]?.path ?? null));
      })
      .catch((err: Error) => {
        if (!cancelled) setReviewError(err.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [task.id, task.updatedAt]);

  useEffect(() => {
    if (!selectedFile) {
      setDiff(null);
      setDiffLoading(false);
      return;
    }
    let cancelled = false;
    setDiffLoading(true);
    api
      .diffTaskFile(task.id, selectedFile)
      .then((d) => !cancelled && setDiff(d))
      .catch((err: Error) => !cancelled && notify('err', err.message))
      .finally(() => !cancelled && setDiffLoading(false));
    return () => {
      cancelled = true;
    };
  }, [task.id, selectedFile, task.updatedAt]);

  const isSim = isSimulatorProvider(task.providerId, providers);
  const isStale = Boolean(task.verificationStale || report?.stale);
  const isSignedOff = Boolean(report?.manualSignedOffAt);
  const requiresSignOff = Boolean(
    report &&
      !isStale &&
      (report.overallStatus === 'incomplete' || report.manualSignOffRequired) &&
      !isSignedOff,
  );
  const canMerge =
    !isViewer &&
    task.status === 'review' &&
    Boolean(report) &&
    !isStale &&
    report!.overallStatus !== 'failed' &&
    (!requiresSignOff || isSignedOff);

  const verify = async () => {
    setVerifying(true);
    try {
      const r = await api.verifyTask(task.id);
      if (r.overallStatus === 'passed') notify('ok', 'All automated checks passed.');
      else if (r.overallStatus === 'incomplete') notify('ok', 'Verification incomplete: manual sign-off required before merge.');
      else notify('err', 'Verification failed. See the failing checks.');
      onRefresh?.();
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setVerifying(false);
    }
  };

  const submitSignOff = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!report?.contentDigest) {
      notify('err', 'Report has no bound content digest. Re-run verification first.');
      return;
    }
    setSigningOff(true);
    try {
      await api.signOffVerification(task.id, {
        contentDigest: report.contentDigest,
        note: signOffNote.trim() || undefined,
        waivedCheckIds: waivedIds.length ? waivedIds : undefined,
      });
      setSignOffNote('');
      setWaivedIds([]);
      setShowSignOff(false);
      notify('ok', `Signed off snapshot ${truncateHash(report.contentDigest, 10)}.`);
      onRefresh?.();
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setSigningOff(false);
    }
  };

  const merge = async () => {
    setMerging(true);
    try {
      const res = await api.mergeTask(task.id, {
        commitMessage: commitMsg.trim() || undefined,
        expectedContentDigest: report?.contentDigest ?? undefined,
        expectedBaseCommit: report?.baseCommit ?? undefined,
      });
      setConfirming(false);
      notify('ok', `Merged "${task.title}" (${res.commitHash.slice(0, 7)}).`);
      onRefresh?.();
      onMerged();
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setMerging(false);
    }
  };

  const meta = taskStatusMeta(task.status);
  const base = review?.baseBranch ?? report?.baseBranch ?? 'main';
  const outOfScope = review?.files.filter((f) => f.outsideScope) ?? [];
  const mergeGateRef = useRef<HTMLDivElement>(null);
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (wasConfirming.current && !confirming) mergeGateRef.current?.querySelector('button')?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);

  const passed = report?.checks.filter((c) => c.status === 'passed').length ?? 0;
  const waivableChecks = useMemo(
    () => (report?.checks ?? []).filter((c) => c.status === 'incomplete' || c.status === 'warning' || c.status === 'skipped'),
    [report],
  );
  const overallMeta = report ? verificationOverallMeta(report.overallStatus, { stale: isStale, signedOff: isSignedOff }) : null;

  const fileList = review?.files ?? [];
  const currentFileIndex = selectedFile ? fileList.findIndex((f) => f.path === selectedFile) : -1;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 max-md:flex-none">
      {/* Header + merge gate */}
      <div className="border-y border-line-strong">
        <div className="flex flex-wrap items-center justify-between gap-4 py-3.5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="headline text-[28px] leading-[1.05] text-fg">{task.title}</h2>
              <StatusBadge meta={meta} />
              {isSim && <SimulatorBadge />}
              {isStale && <Badge tone="bad">Stale evidence</Badge>}
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-fg-subtle">
              {task.branchName && (
                <span className="flex items-center gap-1.5 mono text-[12px]">
                  <GitBranch className="h-3.5 w-3.5 text-fg-faint" />
                  {task.branchName}
                  <span className="text-fg-faint">→</span>
                  {base}
                </span>
              )}
              {review && (
                <span className="mono text-[12px] tabular-nums">
                  {review.files.length} {review.files.length === 1 ? 'file' : 'files'}{' '}
                  <span className="text-ok">+{review.totalInsertions}</span> <span className="text-bad">−{review.totalDeletions}</span>
                </span>
              )}
              {report?.contentDigest && (
                <span className="mono text-[12px] text-fg-subtle" title={report.contentDigest}>
                  digest {truncateHash(report.contentDigest, 10)}
                </span>
              )}
              {report?.baseCommit && (
                <span className="mono text-[12px] text-fg-subtle" title={report.baseCommit}>
                  base {truncateHash(report.baseCommit, 8)}
                </span>
              )}
            </div>
          </div>
          <div ref={mergeGateRef}>
            <MergeGate
              task={task}
              base={base}
              report={report}
              isStale={isStale}
              requiresSignOff={requiresSignOff}
              canMerge={canMerge}
              confirming={confirming}
              isViewer={isViewer}
              onStart={() => setConfirming(true)}
            />
          </div>
        </div>

        {/* Stale banner */}
        {isStale && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 border-t border-bad/30 bg-bad/[0.08] px-4 py-2.5 text-[13px]">
            <div className="flex items-start gap-2 text-fg-muted">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-bad" />
              <div>
                <p className="font-medium text-bad">Verification evidence invalidated (stale)</p>
                <p className="text-[12px]">
                  {report?.staleReason ?? 'Files, base branch, or task scope changed after verification. Merge is blocked until re-verified.'}
                </p>
              </div>
            </div>
            {!isViewer && task.status !== 'done' && task.status !== 'running' && (
              <Button size="sm" variant="secondary" icon={<RefreshCw className={cx('h-3 w-3', verifying && 'animate-spin')} />} onClick={verify} busy={verifying}>
                Re-verify now
              </Button>
            )}
          </div>
        )}

        {/* Incomplete sign-off banner */}
        {requiresSignOff && report && (
          <div className="space-y-2 border-t border-needs/30 bg-needs/[0.07] px-4 py-2.5 text-[13px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="flex items-center gap-2 text-fg-muted">
                <CircleDashed className="h-4 w-4 shrink-0 text-needs" />
                <span>
                  <strong className="text-fg">Manual sign-off required.</strong>{' '}
                  {report.incompleteReasons?.length
                    ? report.incompleteReasons.map((r) => r.replace(/\.?\s*$/, '.')).join(' ')
                    : 'Incomplete or unconfigured checks must be explicitly reviewed before merge.'}
                </span>
              </p>
              {!isViewer && !showSignOff && (
                <Button size="sm" variant="needs" onClick={() => setShowSignOff(true)}>
                  Review &amp; sign off
                </Button>
              )}
            </div>
            {showSignOff && !isViewer && (
              <form onSubmit={submitSignOff} className="space-y-2 rounded-md border border-needs/30 bg-surface p-3">
                {waivableChecks.length > 0 && (
                  <div className="flex flex-wrap gap-x-4 gap-y-1">
                    {waivableChecks.map((c) => (
                      <label key={c.id} className="flex cursor-pointer items-center gap-1.5 text-[12px] text-fg-muted">
                        <input
                          type="checkbox"
                          className="accent-needs"
                          checked={waivedIds.includes(c.id)}
                          onChange={() =>
                            setWaivedIds((prev) => (prev.includes(c.id) ? prev.filter((x) => x !== c.id) : [...prev, c.id]))
                          }
                        />
                        {c.name} ({checkStatusMeta(c.status).label})
                      </label>
                    ))}
                  </div>
                )}
                <textarea
                  rows={2}
                  value={signOffNote}
                  onChange={(e) => setSignOffNote(e.target.value)}
                  placeholder={`Record manual verification for digest ${truncateHash(report.contentDigest, 12)}…`}
                  aria-label="Manual sign-off note"
                  className="field min-h-[52px] text-[13px]"
                  required
                />
                <div className="flex items-center gap-2">
                  <Button type="submit" size="sm" variant="needs" busy={signingOff} disabled={!signOffNote.trim()}>
                    Sign off digest {truncateHash(report.contentDigest, 8)}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setShowSignOff(false)}>
                    Cancel
                  </Button>
                </div>
              </form>
            )}
          </div>
        )}

        {/* Signed-off confirmation */}
        {isSignedOff && report && !isStale && (
          <div className="flex items-center gap-2 border-t border-ok/25 bg-ok/[0.06] px-4 py-2 text-[13px] text-fg-muted">
            <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-ok" />
            <span>
              Signed off by <strong className="text-fg">{report.manualSignedOffBy ?? 'reviewer'}</strong> on digest{' '}
              <span className="mono text-ok">{truncateHash(report.contentDigest, 10)}</span>
              {report.manualSignOffNote ? `: "${report.manualSignOffNote}"` : ''}
            </span>
          </div>
        )}

        {confirming && canMerge && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void merge();
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Escape' || merging) return;
              e.preventDefault();
              setConfirming(false);
            }}
            className="flex flex-wrap items-end gap-3 border-t border-line bg-canvas/40 px-4 py-3"
          >
            <div className="min-w-[260px] flex-1">
              <label htmlFor="merge-msg" className="mb-1.5 block text-[13px] font-medium text-fg-muted">
                Merge commit message
              </label>
              <input id="merge-msg" className="field mono text-[13px]" value={commitMsg} onChange={(e) => setCommitMsg(e.target.value)} autoFocus />
              <p className="mt-1.5 text-[12px] text-fg-subtle">
                Creates a <span className="mono">--no-ff</span> merge commit on <span className="mono">{base}</span> bound to digest{' '}
                <span className="mono text-fg-muted">{truncateHash(report?.contentDigest, 12)}</span>
                {report?.baseCommit ? (
                  <>
                    {' '}and base <span className="mono text-fg-muted">{truncateHash(report.baseCommit, 8)}</span>
                  </>
                ) : null}
                . Host rejects the merge if anything moved. Nothing is pushed.
              </p>
            </div>
            <div className="flex gap-2 pb-[22px]">
              <Button variant="ghost" onClick={() => setConfirming(false)} disabled={merging}>
                Cancel
              </Button>
              <Button variant="success" type="submit" icon={<GitMerge className="h-3.5 w-3.5" />} busy={merging}>
                Confirm merge
              </Button>
            </div>
          </form>
        )}

        {(outOfScope.length > 0 || (report?.secretFindings.length ?? 0) > 0) && (
          <div className="space-y-1.5 border-t border-line px-4 py-2.5 text-[13px]">
            {outOfScope.length > 0 && (
              <p className="flex items-start gap-2 text-fg-muted">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-bad" />
                <span>
                  {outOfScope.length} file{outOfScope.length === 1 ? '' : 's'} changed outside the task's owned scope:{' '}
                  <span className="mono text-[12px] text-bad">{outOfScope.map((f) => f.path).join(', ')}</span>
                </span>
              </p>
            )}
            {report && report.secretFindings.length > 0 && (
              <p className="flex items-start gap-2 text-fg-muted">
                <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-bad" />
                <span>
                  Possible secrets detected: <span className="mono text-[12px] text-bad">{report.secretFindings.join(', ')}</span>
                </span>
              </p>
            )}
          </div>
        )}
      </div>

      {/* Body */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 max-md:flex-none lg:grid-cols-[290px_minmax(0,1fr)] 2xl:grid-cols-[336px_minmax(0,1fr)]">
        <div className="flex min-h-0 flex-col gap-3">
          {/* Verification */}
          <section className="flex max-h-[58%] min-h-0 flex-col rounded-lg border border-line bg-surface max-md:max-h-none">
            <header className="flex items-center justify-between gap-2 border-b border-line px-3.5 py-2">
              <h3 className="text-[13px] font-medium text-fg-muted">Independent verification</h3>
              {!isViewer && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<RefreshCw className={cx('h-3 w-3', verifying && 'animate-spin')} />}
                  onClick={verify}
                  disabled={verifying || task.status === 'done' || task.status === 'running'}
                >
                  {verifying ? 'Running…' : 'Re-run'}
                </Button>
              )}
            </header>
            {liveChecks.length > 0 && (verifying || task.status === 'verifying') && (
              <div className="space-y-1.5 border-b border-line bg-run/[0.04] px-3.5 py-2.5">
                <div className="flex items-center justify-between text-[12px] text-run">
                  <span className="flex items-center gap-1.5 font-medium">
                    <Dot tone="run" live /> Streaming checks…
                  </span>
                  <span className="mono tabular-nums">
                    {liveChecks.filter((c) => c.status !== 'running').length}/{liveChecks.length}
                  </span>
                </div>
                <div className="h-1 overflow-hidden rounded-full bg-hover">
                  <div
                    className="h-full rounded-full bg-run transition-[width] duration-300"
                    style={{
                      width: `${Math.round((liveChecks.filter((c) => c.status !== 'running').length / Math.max(1, liveChecks.length)) * 100)}%`,
                    }}
                  />
                </div>
                <ul className="space-y-1 pt-0.5 text-[12px]">
                  {liveChecks.map((lc) => {
                    const cm = checkStatusMeta(lc.status);
                    return (
                      <li key={lc.checkName} className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-1.5 truncate text-fg-muted">
                          <Dot tone={cm.tone} live={lc.status === 'running'} />
                          <span className="truncate">{lc.checkName}</span>
                        </span>
                        <span className="mono text-[11px] text-fg-faint">{cm.label}</span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {report && overallMeta ? (
              <>
                <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                  <Badge tone={overallMeta.tone}>{overallMeta.label}</Badge>
                  <span className="mono text-[12px] tabular-nums text-fg-subtle">
                    {passed}/{report.checks.length} passed
                  </span>
                </div>
                <p className="-mt-1 px-3.5 pb-2 text-[12px] text-fg-subtle">
                  {breakdown(report.checks)} · attempt {report.attempt} · {duration(report.durationMs)} · {relativeTime(report.completedAt)}
                </p>
                {report.mutatedDuringVerification && (
                  <p className="mx-3.5 mb-2 rounded border border-warn/30 bg-warn/[0.08] px-2 py-1 text-[12px] text-warn">
                    Worktree mutated during verification. Re-run cleanly.
                  </p>
                )}
                <ul className="min-h-0 flex-1 divide-y divide-line overflow-y-auto border-t border-line">
                  {report.checks.map((c) => (
                    <CheckRow key={c.id} check={c} waived={Boolean(report.waivedChecks?.some((w) => w.checkId === c.id))} />
                  ))}
                </ul>
                {taskReports.length > 1 && (
                  <details className="group border-t border-line bg-canvas/30">
                    <summary className="flex items-center gap-1.5 px-3.5 py-1.5 text-[12px] text-fg-subtle hover:text-fg">
                      <History className="h-3 w-3" />
                      {taskReports.length} attempts
                      <ChevronRight className="ml-auto h-3 w-3 transition-transform group-open:rotate-90" />
                    </summary>
                    <ul className="divide-y divide-line border-t border-line">
                      {taskReports.map((rep) => {
                        const rm = verificationOverallMeta(rep.overallStatus, { stale: rep.stale, signedOff: Boolean(rep.manualSignedOffAt) });
                        return (
                          <li key={rep.id} className="flex items-center justify-between gap-2 px-3.5 py-1 text-[12px]">
                            <span className="mono text-fg-muted">#{rep.attempt} · {truncateHash(rep.contentDigest, 8)}</span>
                            <Badge tone={rm.tone} className="h-[16px] text-[11px]">{rm.label}</Badge>
                          </li>
                        );
                      })}
                    </ul>
                  </details>
                )}
              </>
            ) : (
              <p className="px-3.5 py-4 text-[13.5px] text-fg-subtle">
                {task.status === 'running' ? 'Checks run automatically when the agent finishes.' : 'No report yet. Run checks to verify this worktree.'}
              </p>
            )}
          </section>

          {/* Files */}
          <section className="flex min-h-[160px] flex-1 flex-col rounded-lg border border-line bg-surface">
            <header className="flex items-center justify-between border-b border-line px-3.5 py-2">
              <h3 className="text-[13px] font-medium text-fg-muted">
                Changed files <span className="text-fg-faint">{review?.files.length ?? ''}</span>
              </h3>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto p-1">
              {loading && !review ? (
                <p className="flex items-center gap-2 p-3 text-[13px] text-fg-subtle">
                  <Spinner /> Loading changes…
                </p>
              ) : reviewError ? (
                <p className="p-3 text-[13px] text-fg-subtle">
                  {task.status === 'done' ? 'This worktree was cleaned up after merging.' : reviewError}
                </p>
              ) : review?.files.length ? (
                review.files.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    onClick={() => setSelectedFile(f.path)}
                    aria-current={selectedFile === f.path ? 'true' : undefined}
                    className={cx(
                      'flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors',
                      selectedFile === f.path ? 'bg-hover text-fg' : 'text-fg-muted hover:bg-raised',
                    )}
                  >
                    <FileStatus status={f.untracked ? 'A' : f.status} />
                    <span className="min-w-0 flex-1 truncate mono text-[12px]" title={f.path}>
                      {f.path}
                    </span>
                    {f.outsideScope && (
                      <span title="Outside the task's owned files">
                        <AlertTriangle className="h-3 w-3 shrink-0 text-bad" />
                      </span>
                    )}
                    <span className="shrink-0 mono text-[11px] tabular-nums">
                      <span className="text-ok">+{f.insertions}</span> <span className="text-bad">−{f.deletions}</span>
                    </span>
                  </button>
                ))
              ) : (
                <p className="p-3 text-[13px] text-fg-subtle">No changes in this worktree yet.</p>
              )}
            </div>
          </section>
        </div>

        {/* Diff */}
        <section className="flex min-h-[320px] min-w-0 flex-col overflow-hidden rounded-lg border border-line bg-canvas">
          <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3.5">
            <span className="truncate mono text-[13px] text-fg">{selectedFile ?? 'No file selected'}</span>
            <div className="flex shrink-0 items-center gap-2">
              {diffLoading && <Spinner className="text-fg-faint" />}
              {diff?.truncated && <Badge tone="warn">Truncated</Badge>}
            </div>
          </header>
          <div className="@container min-h-0 flex-1 overflow-auto">
            {diff?.patch ? (
              <DiffView
                patch={diff.patch}
                filePath={selectedFile}
                projectId={projectId}
                missionId={task.missionId}
                taskId={task.id}
                comments={comments}
                isViewer={isViewer}
                truncated={diff.truncated}
                mode={diffMode}
                onModeChange={setDiffMode}
                showToolbar
                fileIndex={currentFileIndex >= 0 ? currentFileIndex : undefined}
                fileCount={fileList.length}
                onPrevFile={currentFileIndex > 0 ? () => setSelectedFile(fileList[currentFileIndex - 1]!.path) : undefined}
                onNextFile={currentFileIndex >= 0 && currentFileIndex < fileList.length - 1 ? () => setSelectedFile(fileList[currentFileIndex + 1]!.path) : undefined}
                onCommentAdded={onCommentAdded}
                onCommentUpdated={onCommentUpdated}
                notify={notify}
              />
            ) : (
              <p className="px-4 py-10 text-center text-[13.5px] text-fg-subtle">
                {selectedFile ? (diffLoading ? 'Loading diff…' : diff ? 'No textual changes to show.' : '') : 'Pick a file on the left to read its diff.'}
              </p>
            )}
          </div>
          <div className="shrink-0 border-t border-line bg-surface/60 px-3 py-1.5">
            <WorktreeNotice className="border-0 bg-transparent p-0 text-[12px]" />
          </div>
        </section>
      </div>
    </div>
  );
};

function breakdown(checks: VerificationCheck[]): string {
  const n = (s: VerificationCheck['status']) => checks.filter((c) => c.status === s).length;
  return [
    [n('passed'), 'passed'],
    [n('failed'), 'failed'],
    [n('incomplete'), 'incomplete'],
    [n('warning'), n('warning') === 1 ? 'warning' : 'warnings'],
    [n('skipped'), 'skipped'],
  ]
    .filter(([count]) => count)
    .map(([count, label]) => `${count} ${label}`)
    .join(', ');
}

const MergeGate: React.FC<{
  task: Task;
  base: string;
  report: VerificationReport | null;
  isStale: boolean;
  requiresSignOff: boolean;
  canMerge: boolean;
  confirming: boolean;
  isViewer: boolean;
  onStart: () => void;
}> = ({ task, base, report, isStale, requiresSignOff, canMerge, confirming, isViewer, onStart }) => {
  if (task.status === 'done') {
    return (
      <div className="flex items-center gap-2 text-[13.5px] text-ok">
        <GitMerge className="h-4 w-4" />
        Merged into <span className="mono">{base}</span>
        {task.mergedCommit && <span className="mono text-[12px] text-fg-subtle">{task.mergedCommit.slice(0, 7)}</span>}
      </div>
    );
  }
  if (canMerge) {
    return confirming ? null : (
      <Button variant="success" icon={<GitMerge className="h-3.5 w-3.5" />} onClick={onStart}>
        Merge into {base}
      </Button>
    );
  }
  const reason = isViewer
    ? 'Viewers cannot merge'
    : isStale
      ? 'Stale evidence, verify again first'
      : requiresSignOff
        ? 'Sign-off required before merge'
        : task.status === 'running'
          ? 'Agent still working'
          : task.status === 'verifying'
            ? 'Verification running'
            : task.status === 'repair'
              ? 'Agent repairing failed checks'
              : report?.overallStatus === 'failed'
                ? 'Verification failed'
                : 'Waiting for verification';
  return (
    <div className="flex items-center gap-2 rounded-md border border-line px-3 py-1.5 text-[13px] text-fg-subtle" title="Merging unlocks once verification is fresh and approved.">
      <Lock className="h-3.5 w-3.5" />
      {reason}
    </div>
  );
};

const CheckRow: React.FC<{ check: VerificationCheck; waived?: boolean }> = ({ check: c, waived = false }) => {
  const meta = checkStatusMeta(c.status);
  const Icon =
    c.status === 'passed'
      ? CheckCircle2
      : c.status === 'failed'
        ? XCircle
        : c.status === 'incomplete'
          ? CircleDashed
          : c.status === 'warning'
            ? AlertTriangle
            : MinusCircle;
  const iconColor = { ok: 'text-ok', bad: 'text-bad', warn: 'text-warn', needs: 'text-needs', run: 'text-run', neutral: 'text-fg-subtle', faint: 'text-fg-faint' }[meta.tone];
  return (
    <li>
      <details className="group" open={c.status === 'failed' || c.status === 'incomplete'}>
        <summary className="flex items-center gap-2 px-3.5 py-2 text-[13.5px] hover:bg-raised/60">
          <Icon className={cx('h-3.5 w-3.5 shrink-0', iconColor)} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-fg">{c.name}</span>
          <Badge tone={waived ? 'ok' : meta.tone} className="h-[18px] px-1 text-[11px]">
            {waived ? 'Waived' : meta.label}
          </Badge>
          <ChevronRight className="h-3 w-3 shrink-0 text-fg-faint transition-transform group-open:rotate-90" />
        </summary>
        <div className="space-y-1.5 px-3.5 pb-3 pl-9 text-[13px]">
          <p className="text-[12px] text-fg-faint">{c.category}</p>
          {c.summary && <p className="leading-relaxed text-fg-muted">{c.summary}</p>}
          {c.command && (
            <p className="mono text-[12px] text-fg-subtle">
              $ {c.command}
              {c.exitCode !== null && <span className="text-fg-faint"> · exit {c.exitCode}</span>}
              <span className="text-fg-faint"> · {duration(c.durationMs)}</span>
            </p>
          )}
          {c.output && (
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-canvas p-2 mono text-[12px] leading-relaxed text-fg-muted">
              {c.output}
            </pre>
          )}
        </div>
      </details>
    </li>
  );
};

const FileStatus: React.FC<{ status: string }> = ({ status }) => {
  const s = status.trim().charAt(0).toUpperCase() || 'M';
  const color = s === 'A' || s === '?' ? 'text-ok' : s === 'D' ? 'text-bad' : s === 'R' ? 'text-run' : 'text-warn';
  return <span className={cx('w-3 shrink-0 text-center mono text-[12px] font-semibold', color)}>{s === '?' ? 'A' : s}</span>;
};
