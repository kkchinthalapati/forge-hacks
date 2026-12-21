import React, { useEffect, useState } from 'react';
import type { GitDiffResult, GitReview, Task, VerificationReport } from '@forge/protocol';
import { AlertTriangle, CheckCircle2, ChevronRight, FileDiff, GitMerge, RefreshCw, ShieldCheck, XCircle } from 'lucide-react';
import { api } from '../lib/api.ts';
import { checkStatusMeta, taskStatusMeta } from '../lib/status.ts';

interface ReviewPanelProps {
  tasks: Task[];
  verifications: VerificationReport[];
  selectedTaskId: string | null;
  onSelectTask: (id: string) => void;
  onMerged: (msg: string) => void;
  onError: (msg: string) => void;
}

export const ReviewPanel: React.FC<ReviewPanelProps> = ({
  tasks,
  verifications,
  selectedTaskId,
  onSelectTask,
  onMerged,
  onError,
}) => {
  const reviewable = tasks.filter((t) => Boolean(t.worktreeName));
  const activeTask = reviewable.find((t) => t.id === selectedTaskId) ?? reviewable[0] ?? null;

  const [review, setReview] = useState<GitReview | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [diff, setDiff] = useState<GitDiffResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [confirmMerge, setConfirmMerge] = useState(false);
  const [commitMsg, setCommitMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const report = activeTask
    ? verifications.find((v) => v.id === activeTask.latestVerificationId) ??
      verifications.find((v) => v.taskId === activeTask.id) ??
      null
    : null;

  useEffect(() => {
    if (!activeTask) {
      setReview(null);
      setSelectedFile(null);
      setDiff(null);
      return;
    }
    setCommitMsg(`merge(forge): ${activeTask.title} [${activeTask.id.slice(0, 8)}]`);
    setConfirmMerge(false);
    setLoading(true);
    api.reviewTask(activeTask.id)
      .then((res) => {
        setReview(res);
        setSelectedFile((prev) => (prev && res.files.some((f) => f.path === prev) ? prev : res.files[0]?.path ?? null));
      })
      .catch((err) => onError(err.message))
      .finally(() => setLoading(false));
  }, [activeTask?.id, activeTask?.updatedAt]);

  useEffect(() => {
    if (!activeTask || !selectedFile) {
      setDiff(null);
      return;
    }
    api.diffTaskFile(activeTask.id, selectedFile)
      .then(setDiff)
      .catch((err) => onError(err.message));
  }, [activeTask?.id, selectedFile]);

  const handleVerify = async () => {
    if (!activeTask) return;
    setBusy(true);
    try {
      await api.verifyTask(activeTask.id);
      onMerged(`Verification complete for "${activeTask.title}".`);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleMerge = async () => {
    if (!activeTask) return;
    setBusy(true);
    try {
      const res = await api.mergeTask(activeTask.id, commitMsg);
      setConfirmMerge(false);
      onMerged(`Merged "${activeTask.title}" at commit ${res.commitHash}.`);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!reviewable.length) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-2 rounded-md border border-dashed border-[#2D333F] text-sm text-[#6E7686]">
        <FileDiff className="h-5 w-5" />
        <span>No task worktrees are ready for diff review yet.</span>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      {/* Task selector strip */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1">
        {reviewable.map((t) => {
          const meta = taskStatusMeta(t.status);
          const isSel = activeTask?.id === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => onSelectTask(t.id)}
              className={`flex shrink-0 items-center gap-2 rounded-md border px-3 py-1.5 text-xs transition-colors ${
                isSel
                  ? 'border-[#E5A445] bg-[#171A20] text-[#ECEEF2]'
                  : 'border-[#22262F] bg-[#111317] text-[#A1A8B6] hover:border-[#2D333F]'
              }`}
            >
              <span className={`h-2 w-2 rounded-full ${meta.dot}`} />
              <span className="max-w-[200px] truncate font-medium">{t.title}</span>
              <span className="mono text-[10px] text-[#6E7686]">{t.status}</span>
            </button>
          );
        })}
      </div>

      {activeTask && (
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 xl:grid-cols-12">
          {/* Left: Verification report + changed files */}
          <div className="flex min-h-0 flex-col gap-3 xl:col-span-4">
            <div className="rounded-md border border-[#22262F] bg-[#111317] p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-[#E5A445]" />
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-[#ECEEF2]">
                    Independent Verification
                  </h3>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleVerify}
                  className="flex items-center gap-1 rounded border border-[#2D333F] bg-[#171A20] px-2 py-1 text-[11px] text-[#ECEEF2] hover:bg-[#1E222A] disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${busy ? 'animate-spin' : ''}`} />
                  Re-verify
                </button>
              </div>

              {report ? (
                <div className="mt-3 space-y-2">
                  <div className="flex items-center justify-between rounded border border-[#22262F] bg-[#0B0C0E] px-2.5 py-2 text-xs">
                    <span className="flex items-center gap-1.5 font-medium">
                      {report.overallStatus === 'passed' ? (
                        <CheckCircle2 className="h-4 w-4 text-[#3FB980]" />
                      ) : (
                        <XCircle className="h-4 w-4 text-[#E55C65]" />
                      )}
                      {report.overallStatus === 'passed' ? 'All checks passed' : 'Verification failed'}
                    </span>
                    <span className="mono tabular-nums text-[11px] text-[#6E7686]">
                      attempt {report.attempt} · {report.durationMs}ms
                    </span>
                  </div>
                  <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
                    {report.checks.map((c) => {
                      const cm = checkStatusMeta(c.status);
                      return (
                        <details key={c.id} className="group rounded border border-[#22262F] bg-[#0E1014]">
                          <summary className="flex cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-xs">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <ChevronRight className="h-3 w-3 shrink-0 text-[#6E7686] transition-transform group-open:rotate-90" />
                              <span className="truncate text-[#ECEEF2]">{c.name}</span>
                            </span>
                            <span className={`shrink-0 rounded border px-1.5 py-0.5 mono text-[10px] font-semibold ${cm.color}`}>
                              {cm.label}
                            </span>
                          </summary>
                          <div className="border-t border-[#22262F] px-2.5 py-2 text-[11px] text-[#A1A8B6]">
                            <p className="mb-1">{c.summary}</p>
                            {c.command && <p className="mb-1 mono text-[10px] text-[#6E7686]">$ {c.command}</p>}
                            <pre className="max-h-32 overflow-auto rounded bg-[#08090B] p-2 mono text-[10px] text-[#C4CAD6]">
                              {c.output}
                            </pre>
                          </div>
                        </details>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <p className="mt-2 text-xs text-[#6E7686]">No verification report yet. Click Re-verify to run checks.</p>
              )}
            </div>

            <div className="flex min-h-0 flex-1 flex-col rounded-md border border-[#22262F] bg-[#111317]">
              <div className="flex items-center justify-between border-b border-[#22262F] px-3 py-2 text-xs">
                <span className="font-semibold uppercase tracking-wider text-[#A1A8B6]">
                  Changed Files ({review?.files.length ?? 0})
                </span>
                {review && (
                  <span className="mono tabular-nums text-[11px]">
                    <span className="text-[#3FB980]">+{review.totalInsertions}</span>{' '}
                    <span className="text-[#E55C65]">-{review.totalDeletions}</span>
                  </span>
                )}
              </div>
              <div className="flex-1 overflow-y-auto p-1.5">
                {loading ? (
                  <div className="p-3 text-xs text-[#6E7686]">Loading diff summary...</div>
                ) : review?.files.length ? (
                  review.files.map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      onClick={() => setSelectedFile(f.path)}
                      className={`flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs ${
                        selectedFile === f.path ? 'bg-[#1E222A] text-[#ECEEF2]' : 'text-[#A1A8B6] hover:bg-[#171A20]'
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1.5 mono text-[11px]">
                        <span className="w-3 shrink-0 font-semibold text-[#E5A445]">{f.status}</span>
                        <span className="truncate">{f.path}</span>
                        {f.outsideScope && (
                          <span title="Outside assigned ownedPaths scope">
                            <AlertTriangle className="h-3 w-3 shrink-0 text-[#E55C65]" />
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 mono tabular-nums text-[10px]">
                        <span className="text-[#3FB980]">+{f.insertions}</span>{' '}
                        <span className="text-[#E55C65]">-{f.deletions}</span>
                      </span>
                    </button>
                  ))
                ) : (
                  <div className="p-3 text-xs text-[#6E7686]">No modified files in this worktree.</div>
                )}
              </div>
              {/* Explicit Human Merge Gate */}
              <div className="border-t border-[#22262F] p-3">
                {activeTask.status === 'done' ? (
                  <div className="flex items-center gap-2 text-xs text-[#3FB980]">
                    <GitMerge className="h-4 w-4" />
                    <span>Merged at commit <span className="mono">{activeTask.mergedCommit}</span></span>
                  </div>
                ) : activeTask.status === 'review' ? (
                  confirmMerge ? (
                    <div className="space-y-2">
                      <label className="block text-[11px] text-[#A1A8B6]">Merge commit message</label>
                      <input
                        value={commitMsg}
                        onChange={(e) => setCommitMsg(e.target.value)}
                        className="w-full rounded border border-[#2D333F] bg-[#0B0C0E] px-2 py-1.5 mono text-[11px] text-[#ECEEF2] focus:border-[#E5A445] focus:outline-none"
                      />
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={handleMerge}
                          className="flex flex-1 items-center justify-center gap-1.5 rounded bg-[#3FB980] px-3 py-1.5 text-xs font-semibold text-[#08120C] hover:bg-[#49C98E] disabled:opacity-50"
                        >
                          <GitMerge className="h-3.5 w-3.5" />
                          Confirm Merge into {review?.baseBranch ?? 'main'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmMerge(false)}
                          className="rounded border border-[#2D333F] px-2.5 py-1.5 text-xs text-[#A1A8B6] hover:bg-[#171A20]"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmMerge(true)}
                      className="flex w-full items-center justify-center gap-1.5 rounded bg-[#E5A445] px-3 py-2 text-xs font-semibold text-[#111317] hover:bg-[#EFB359]"
                    >
                      <GitMerge className="h-3.5 w-3.5" />
                      Approve & Merge into {review?.baseBranch ?? 'main'}
                    </button>
                  )
                ) : (
                  <p className="text-[11px] text-[#6E7686]">
                    Merge gate locked until independent verification passes (`review` state).
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Right: Unified Diff Viewer */}
          <div className="flex min-h-0 flex-col rounded-md border border-[#22262F] bg-[#0B0C0E] xl:col-span-8">
            <div className="flex items-center justify-between border-b border-[#22262F] bg-[#111317] px-3 py-2 text-xs">
              <span className="mono text-[#ECEEF2]">{selectedFile ?? 'Select a file to inspect patch'}</span>
              {activeTask.branchName && (
                <span className="mono text-[11px] text-[#6E7686]">
                  {activeTask.branchName} → {review?.baseBranch ?? 'main'}
                </span>
              )}
            </div>
            <div className="flex-1 overflow-auto p-2 mono text-[12px] leading-relaxed">
              {diff?.patch ? (
                diff.patch.split('\n').map((line, i) => {
                  const isAdd = line.startsWith('+') && !line.startsWith('+++');
                  const isDel = line.startsWith('-') && !line.startsWith('---');
                  const isHunk = line.startsWith('@@');
                  return (
                    <div
                      key={i}
                      className={`whitespace-pre px-2 ${
                        isAdd
                          ? 'bg-[#3FB980]/12 text-[#8EE6B8]'
                          : isDel
                            ? 'bg-[#E55C65]/12 text-[#F39EA4]'
                            : isHunk
                              ? 'bg-[#5AA9E6]/10 text-[#86C7F5]'
                              : 'text-[#C4CAD6]'
                      }`}
                    >
                      {line || ' '}
                    </div>
                  );
                })
              ) : (
                <div className="flex h-48 items-center justify-center text-xs text-[#6E7686]">
                  Select a modified file to inspect its unified Git diff.
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
