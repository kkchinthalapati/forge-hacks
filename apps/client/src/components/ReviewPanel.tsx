import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { AnchoredComment, CheckStatus, GitDiffResult, GitReview, Task, VerificationCheck, VerificationReport } from '@forge/protocol';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  CircleDashed,
  FileDiff,
  GitBranch,
  GitMerge,
  Lock,
  MinusCircle,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import { api } from '../lib/api.ts';
import { checkStatusMeta, duration, relativeTime, taskStatusMeta } from '../lib/status.ts';
import { DiffView } from './DiffView.tsx';
import { Badge, Button, Dot, EmptyState, Spinner, StatusBadge, cx } from './ui.tsx';

interface ReviewPanelProps {
  projectId: string;
  tasks: Task[];
  verifications: VerificationReport[];
  comments: AnchoredComment[];
  liveVerification: Record<string, Array<{ checkName: string; status: CheckStatus | 'running' }>>;
  selectedTaskId: string | null;
  isViewer: boolean;
  onSelectTask: (id: string) => void;
  onCommentAdded: (comment: AnchoredComment) => void;
  onCommentUpdated: (comment: AnchoredComment) => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}

const GROUPS: Array<{ key: string; label: string; match: (t: Task) => boolean }> = [
  { key: 'ready', label: 'Ready to merge', match: (t) => t.status === 'review' },
  { key: 'attention', label: 'Needs attention', match: (t) => t.status === 'failed' || t.status === 'blocked' },
  { key: 'progress', label: 'In progress', match: (t) => ['running', 'verifying', 'repair', 'queued'].includes(t.status) },
  { key: 'merged', label: 'Merged', match: (t) => t.status === 'done' },
  { key: 'other', label: 'Other', match: (t) => t.status === 'cancelled' },
];

export const ReviewPanel: React.FC<ReviewPanelProps> = ({
  projectId,
  tasks,
  verifications,
  comments,
  liveVerification,
  selectedTaskId,
  isViewer,
  onSelectTask,
  onCommentAdded,
  onCommentUpdated,
  notify,
}) => {
  const reviewable = useMemo(() => tasks.filter((t) => Boolean(t.worktreeName)), [tasks]);
  const groups = useMemo(
    () => GROUPS.map((g) => ({ ...g, tasks: reviewable.filter(g.match) })).filter((g) => g.tasks.length),
    [reviewable],
  );
  const fallback = groups[0]?.tasks[0] ?? null;
  const activeTask = reviewable.find((t) => t.id === selectedTaskId) ?? fallback;

  if (!reviewable.length) {
    return (
      <EmptyState
        className="mx-auto mt-8 max-w-xl"
        icon={<FileDiff className="h-6 w-6" />}
        title="Nothing to review yet"
        body="Once an agent finishes a task in its worktree, FORGE verifies it independently and it shows up here with its diff and evidence."
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 gap-4 max-md:h-auto max-md:shrink-0 max-md:flex-col">
      <nav aria-label="Tasks to review" className="flex w-[200px] shrink-0 2xl:w-[244px] flex-col gap-4 overflow-y-auto max-md:w-full">
        {groups.map((g) => (
          <div key={g.key}>
            <h3 className="mb-1 px-2 text-[11px] font-medium uppercase tracking-[0.06em] text-fg-faint">
              {g.label} <span className="ml-1 tabular-nums">{g.tasks.length}</span>
            </h3>
            <ul>
              {g.tasks.map((t) => {
                const meta = taskStatusMeta(t.status);
                const sel = activeTask?.id === t.id;
                return (
                  <li key={t.id}>
                    <button
                      type="button"
                      onClick={() => onSelectTask(t.id)}
                      aria-current={sel ? 'true' : undefined}
                      className={cx(
                        'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px] transition-colors',
                        sel ? 'bg-hover text-fg' : 'text-fg-muted hover:bg-raised hover:text-fg',
                      )}
                    >
                      <Dot tone={meta.tone} live={meta.live} />
                      <span className="truncate">{t.title}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      {activeTask && (
        <TaskReview
          key={activeTask.id}
          projectId={projectId}
          task={activeTask}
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
          notify={notify}
          onMerged={() => {
            const next = reviewable.find((t) => t.status === 'review' && t.id !== activeTask.id);
            if (next) onSelectTask(next.id);
          }}
        />
      )}
    </div>
  );
};

/* ---------------------------------------------------------------- */

const TaskReview: React.FC<{
  projectId: string;
  task: Task;
  comments: AnchoredComment[];
  liveChecks: Array<{ checkName: string; status: CheckStatus | 'running' }>;
  isViewer: boolean;
  report: VerificationReport | null;
  onCommentAdded: (comment: AnchoredComment) => void;
  onCommentUpdated: (comment: AnchoredComment) => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
  onMerged: () => void;
}> = ({ projectId, task, comments, liveChecks, isViewer, report, onCommentAdded, onCommentUpdated, notify, onMerged }) => {
  const [review, setReview] = useState<GitReview | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [diff, setDiff] = useState<GitDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [commitMsg, setCommitMsg] = useState(`merge(forge): ${task.title}`);
  const [verifying, setVerifying] = useState(false);
  const [merging, setMerging] = useState(false);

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

  const verify = async () => {
    setVerifying(true);
    try {
      const r = await api.verifyTask(task.id);
      notify(r.overallStatus === 'passed' ? 'ok' : 'err', r.overallStatus === 'passed' ? 'All checks passed.' : 'Verification failed — see the failing checks.');
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setVerifying(false);
    }
  };

  const merge = async () => {
    setMerging(true);
    try {
      const res = await api.mergeTask(task.id, commitMsg.trim() || undefined);
      setConfirming(false);
      notify('ok', `Merged "${task.title}" (${res.commitHash.slice(0, 7)}).`);
      onMerged();
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setMerging(false);
    }
  };

  const meta = taskStatusMeta(task.status);
  const base = review?.baseBranch ?? 'main';
  const outOfScope = review?.files.filter((f) => f.outsideScope) ?? [];
  // Closing the confirm row unmounts the focused element; hand focus back to the merge button.
  const mergeGateRef = useRef<HTMLDivElement>(null);
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (wasConfirming.current && !confirming) mergeGateRef.current?.querySelector('button')?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);

  const passed = report?.checks.filter((c) => c.status === 'passed').length ?? 0;
  const failedChecks = report?.checks.filter((c) => c.status === 'failed') ?? [];
  // Warnings are criteria with no automated check, so a person has to confirm them.
  const signOffs = report?.checks.filter((c) => c.status === 'warning').length ?? 0;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 max-md:flex-none">
      {/* Header + merge gate */}
      <div className="rounded-lg border border-line bg-surface">
        <div className="flex flex-wrap items-start justify-between gap-4 px-4 py-3.5">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-[15px] font-semibold text-fg">{task.title}</h2>
              <StatusBadge meta={meta} />
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-fg-subtle">
              {task.branchName && (
                <span className="flex items-center gap-1.5 mono text-[11.5px]">
                  <GitBranch className="h-3.5 w-3.5 text-fg-faint" />
                  {task.branchName}
                  <span className="text-fg-faint">→</span>
                  {base}
                </span>
              )}
              {review && (
                <span className="mono text-[11.5px] tabular-nums">
                  {review.files.length} {review.files.length === 1 ? 'file' : 'files'}{' '}
                  <span className="text-ok">+{review.totalInsertions}</span> <span className="text-bad">−{review.totalDeletions}</span>
                </span>
              )}
              {review && review.commits.length > 0 && (
                <span>
                  {review.commits.length} commit{review.commits.length === 1 ? '' : 's'}
                </span>
              )}
            </div>
          </div>
          <div ref={mergeGateRef}>
            <MergeGate
              task={task}
              base={base}
              report={report}
              confirming={confirming}
              isViewer={isViewer}
              onStart={() => setConfirming(true)}
            />
          </div>
        </div>

        {confirming && task.status === 'review' && (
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
              <label htmlFor="merge-msg" className="mb-1.5 block text-[12px] font-medium text-fg-muted">
                Merge commit message
              </label>
              <input id="merge-msg" className="field mono text-[12px]" value={commitMsg} onChange={(e) => setCommitMsg(e.target.value)} autoFocus />
              <p className="mt-1.5 text-[11.5px] text-fg-faint">
                Creates a <span className="mono">--no-ff</span> merge commit on <span className="mono">{base}</span> in your local repo. Nothing is pushed.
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
          <div className="space-y-1.5 border-t border-line px-4 py-2.5 text-[12px]">
            {outOfScope.length > 0 && (
              <p className="flex items-start gap-2 text-fg-muted">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-bad" />
                <span>
                  {outOfScope.length} file{outOfScope.length === 1 ? '' : 's'} changed outside the task's owned scope:{' '}
                  <span className="mono text-[11.5px] text-bad">{outOfScope.map((f) => f.path).join(', ')}</span>
                </span>
              </p>
            )}
            {report && report.secretFindings.length > 0 && (
              <p className="flex items-start gap-2 text-fg-muted">
                <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-bad" />
                <span>
                  Possible secrets detected: <span className="mono text-[11.5px] text-bad">{report.secretFindings.join(', ')}</span>
                </span>
              </p>
            )}
          </div>
        )}
      </div>

      {/* Body */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 max-md:flex-none lg:grid-cols-[272px_minmax(0,1fr)] 2xl:grid-cols-[320px_minmax(0,1fr)]">
        <div className="flex min-h-0 flex-col gap-3">
          {/* Verification */}
          <section className="flex max-h-[55%] min-h-0 flex-col max-md:max-h-none rounded-lg border border-line bg-surface">
            <header className="flex items-center justify-between gap-2 border-b border-line px-3.5 py-2">
              <h3 className="text-[12px] font-medium text-fg-muted">Independent verification</h3>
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
                <div className="flex items-center justify-between text-[11px] text-run">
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
                <ul className="space-y-1 pt-0.5 text-[11.5px]">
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
              </div>
            )}
            {report ? (
              <>
                <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                  <span className="flex items-center gap-2 text-[13px] font-medium">
                    {report.overallStatus === 'passed' ? (
                      <CheckCircle2 className="h-4 w-4 text-ok" />
                    ) : (
                      <XCircle className="h-4 w-4 text-bad" />
                    )}
                    {report.overallStatus === 'passed' ? (signOffs ? `Checks passed, ${signOffs} for you to confirm` : 'All checks passed') : `${failedChecks.length} check${failedChecks.length === 1 ? '' : 's'} failed`}
                  </span>
                  <span className="mono text-[11px] tabular-nums text-fg-faint">
                    {passed}/{report.checks.length}
                  </span>
                </div>
                <p className="-mt-1 px-3.5 pb-2 text-[11.5px] text-fg-faint">
                  {breakdown(report.checks)} · attempt {report.attempt} · {duration(report.durationMs)} · {relativeTime(report.completedAt)}
                </p>
                <ul className="min-h-0 flex-1 divide-y divide-line overflow-y-auto border-t border-line">
                  {report.checks.map((c) => (
                    <CheckRow key={c.id} check={c} />
                  ))}
                </ul>
              </>
            ) : (
              <p className="px-3.5 py-4 text-[12.5px] text-fg-subtle">
                {task.status === 'running' ? 'Checks run automatically when the agent finishes.' : 'No report yet. Run checks to verify this worktree.'}
              </p>
            )}
          </section>

          {/* Files */}
          <section className="flex min-h-[160px] flex-1 flex-col rounded-lg border border-line bg-surface">
            <header className="flex items-center justify-between border-b border-line px-3.5 py-2">
              <h3 className="text-[12px] font-medium text-fg-muted">
                Changed files <span className="text-fg-faint">{review?.files.length ?? ''}</span>
              </h3>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto p-1">
              {loading && !review ? (
                <p className="flex items-center gap-2 p-3 text-[12px] text-fg-subtle">
                  <Spinner /> Loading changes…
                </p>
              ) : reviewError ? (
                <p className="p-3 text-[12px] text-fg-subtle">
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
                    <span className="min-w-0 flex-1 truncate mono text-[11.5px]" title={f.path}>
                      {f.path}
                    </span>
                    {f.outsideScope && (
                      <span title="Outside the task's owned files">
                        <AlertTriangle className="h-3 w-3 shrink-0 text-bad" />
                      </span>
                    )}
                    <span className="shrink-0 mono text-[10.5px] tabular-nums">
                      <span className="text-ok">+{f.insertions}</span> <span className="text-bad">−{f.deletions}</span>
                    </span>
                  </button>
                ))
              ) : (
                <p className="p-3 text-[12px] text-fg-subtle">No changes in this worktree yet.</p>
              )}
            </div>
          </section>
        </div>

        {/* Diff */}
        <section className="flex min-h-[320px] min-w-0 flex-col overflow-hidden rounded-lg border border-line bg-canvas">
          <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3.5">
            <span className="truncate mono text-[12px] text-fg">{selectedFile ?? 'No file selected'}</span>
            {diffLoading && <Spinner className="text-fg-faint" />}
            {diff?.truncated && <Badge tone="warn">truncated</Badge>}
          </header>
          <div className="@container min-h-0 flex-1 overflow-auto py-1">
            {diff?.patch ? (
              <DiffView
                patch={diff.patch}
                filePath={selectedFile}
                projectId={projectId}
                missionId={task.missionId}
                taskId={task.id}
                comments={comments}
                isViewer={isViewer}
                onCommentAdded={onCommentAdded}
                onCommentUpdated={onCommentUpdated}
                notify={notify}
              />
            ) : (
              <p className="px-4 py-10 text-center text-[12.5px] text-fg-faint">
                {selectedFile ? (diffLoading ? 'Loading diff…' : 'No textual changes to show.') : 'Pick a file on the left to read its diff.'}
              </p>
            )}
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
  confirming: boolean;
  isViewer: boolean;
  onStart: () => void;
}> = ({ task, base, report, confirming, isViewer, onStart }) => {
  if (task.status === 'done') {
    return (
      <div className="flex items-center gap-2 text-[12.5px] text-ok">
        <GitMerge className="h-4 w-4" />
        Merged into <span className="mono">{base}</span>
        {task.mergedCommit && <span className="mono text-[11.5px] text-fg-subtle">{task.mergedCommit.slice(0, 7)}</span>}
      </div>
    );
  }
  if (task.status === 'review') {
    if (isViewer) {
      return (
        <div className="flex items-center gap-2 rounded-md border border-ok/30 bg-ok/10 px-3 py-1.5 text-[12px] text-ok">
          Verified · viewer mode
        </div>
      );
    }
    return confirming ? null : (
      <Button variant="success" icon={<GitMerge className="h-3.5 w-3.5" />} onClick={onStart}>
        Merge into {base}
      </Button>
    );
  }
  const reason =
    task.status === 'running'
      ? 'Agent still working'
      : task.status === 'verifying'
        ? 'Verification running'
        : task.status === 'repair'
          ? 'Agent repairing failed checks'
          : report?.overallStatus === 'failed'
            ? 'Verification failed'
            : 'Waiting for verification';
  return (
    <div className="flex items-center gap-2 rounded-md border border-line px-3 py-1.5 text-[12px] text-fg-subtle" title="Merging unlocks once independent verification passes.">
      <Lock className="h-3.5 w-3.5" />
      {reason}
    </div>
  );
};

const CheckRow: React.FC<{ check: VerificationCheck }> = ({ check: c }) => {
  const meta = checkStatusMeta(c.status);
  const Icon = c.status === 'passed' ? CheckCircle2 : c.status === 'failed' ? XCircle : c.status === 'warning' ? AlertTriangle : c.status === 'skipped' ? MinusCircle : CircleDashed;
  const iconColor = { ok: 'text-ok', bad: 'text-bad', warn: 'text-warn', needs: 'text-needs', run: 'text-run', neutral: 'text-fg-subtle', faint: 'text-fg-faint' }[meta.tone];
  return (
    <li>
      <details className="group" open={c.status === 'failed'}>
        <summary className="flex items-center gap-2 px-3.5 py-2 text-[12.5px] hover:bg-raised/60">
          <Icon className={cx('h-3.5 w-3.5 shrink-0', iconColor)} aria-label={meta.label} />
          <span className="min-w-0 flex-1 truncate text-fg">{c.name}</span>
          <span className="shrink-0 text-[11px] text-fg-faint">{c.category}</span>
          <ChevronRight className="h-3 w-3 shrink-0 text-fg-faint transition-transform group-open:rotate-90" />
        </summary>
        <div className="space-y-1.5 px-3.5 pb-3 pl-9 text-[12px]">
          {c.summary && <p className="leading-relaxed text-fg-muted">{c.summary}</p>}
          {c.command && (
            <p className="mono text-[11px] text-fg-subtle">
              $ {c.command}
              {c.exitCode !== null && <span className="text-fg-faint"> · exit {c.exitCode}</span>}
              <span className="text-fg-faint"> · {duration(c.durationMs)}</span>
            </p>
          )}
          {c.output && (
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-canvas p-2 mono text-[11px] leading-relaxed text-fg-muted">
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
  return <span className={cx('w-3 shrink-0 text-center mono text-[11px] font-semibold', color)}>{s === '?' ? 'A' : s}</span>;
};
