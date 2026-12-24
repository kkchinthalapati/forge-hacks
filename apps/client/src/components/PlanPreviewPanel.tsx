import React, { useEffect, useMemo, useState } from 'react';
import type { Mission, PlanPreview, PlanPreviewIssue, PlanPreviewWave, Project, ProviderInfo, Task } from '@forge/protocol';
import {
  AlertTriangle,
  ArrowRight,
  ChevronRight,
  FolderSearch,
  GitBranch,
  Layers,
  Pencil,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import { api } from '../lib/api.ts';
import { isSimulatorProvider } from '../lib/status.ts';
import { pathsOverlap, type NavView } from '../lib/workflow.ts';
import { Badge, Button, Panel, PathChip, ReadinessBadge, SimulatorBadge, Spinner, cx } from './ui.tsx';

interface PlanPreviewPanelProps {
  mission: Mission;
  project: Project | null;
  tasks: Task[];
  providers: ProviderInfo[];
  isViewer: boolean;
  onSelectTask: (id: string) => void;
  onEditTask: (task: Task) => void;
  onNavigate: (view: NavView, taskId?: string) => void;
}

/** Deterministic local fallback computed strictly from real task/project data when the host endpoint is unavailable. */
function computeLocalFallbackPreview(
  mission: Mission,
  project: Project | null,
  tasks: Task[],
  providers: ProviderInfo[],
): PlanPreview {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const depthMemo = new Map<string, number>();
  let hasCycles = false;

  const getDepth = (id: string, stack = new Set<string>()): number => {
    const cached = depthMemo.get(id);
    if (cached !== undefined) return cached;
    if (stack.has(id)) {
      hasCycles = true;
      return 0;
    }
    stack.add(id);
    const t = byId.get(id);
    const deps = (t?.dependsOn ?? []).filter((d) => byId.has(d));
    const depth = deps.length ? 1 + Math.max(...deps.map((d) => getDepth(d, stack))) : 0;
    stack.delete(id);
    depthMemo.set(id, depth);
    return depth;
  };

  const waveBuckets = new Map<number, string[]>();
  for (const t of tasks) {
    const d = getDepth(t.id);
    waveBuckets.set(d, [...(waveBuckets.get(d) ?? []), t.id]);
  }
  const waves: PlanPreviewWave[] = Array.from(waveBuckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([wave, taskIds]) => ({ wave: wave + 1, taskIds }));

  // Longest chain for critical path
  const chainMemo = new Map<string, string[]>();
  const getChain = (id: string, stack = new Set<string>()): string[] => {
    const cached = chainMemo.get(id);
    if (cached) return cached;
    if (stack.has(id)) return [id];
    stack.add(id);
    const t = byId.get(id);
    const deps = (t?.dependsOn ?? []).filter((d) => byId.has(d));
    let best: string[] = [];
    for (const d of deps) {
      const c = getChain(d, stack);
      if (c.length > best.length) best = c;
    }
    stack.delete(id);
    const res = [...best, id];
    chainMemo.set(id, res);
    return res;
  };

  let criticalPath: string[] = [];
  for (const t of tasks) {
    const c = getChain(t.id);
    if (c.length > criticalPath.length) criticalPath = c;
  }

  const issues: PlanPreviewIssue[] = [];
  const simulatorTaskIds: string[] = [];

  for (const t of tasks) {
    if (isSimulatorProvider(t.providerId, providers)) {
      simulatorTaskIds.push(t.id);
      issues.push({
        id: `sim:${t.id}`,
        kind: 'simulator-provider',
        severity: 'medium',
        taskIds: [t.id],
        paths: [],
        summary: `"${t.title}" is assigned to the offline simulator provider.`,
        suggestion: 'Switch to an authenticated real agent provider before production execution, or confirm this run is intentionally simulated.',
      });
    }
    if (!t.ownedPaths.length) {
      issues.push({
        id: `empty:${t.id}`,
        kind: 'empty-scope',
        severity: 'high',
        taskIds: [t.id],
        paths: [],
        summary: `"${t.title}" has no owned file scope.`,
        suggestion: 'Assign explicit ownedPaths so agents cannot drift into unrelated files.',
      });
    }
    const missingDeps = t.dependsOn.filter((d) => !byId.has(d));
    if (missingDeps.length) {
      issues.push({
        id: `missing-dep:${t.id}`,
        kind: 'missing-dependency',
        severity: 'high',
        taskIds: [t.id],
        paths: [],
        summary: `"${t.title}" references ${missingDeps.length} missing dependency ID(s).`,
        suggestion: 'Edit the task dependencies to remove stale references.',
      });
    }
    if (t.acceptanceCriteria.some((c) => !c.command && !c.expectFile)) {
      issues.push({
        id: `manual:${t.id}`,
        kind: 'manual-criteria',
        severity: 'low',
        taskIds: [t.id],
        paths: [],
        summary: `"${t.title}" has acceptance criteria without an automated command.`,
        suggestion: 'Add a command or expectFile, or expect manual sign-off during Mission Review.',
      });
    }
  }

  // Pairwise ownership overlap check among unordered tasks
  const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (byId.get(from)?.dependsOn ?? []).some((d) => reaches(d, target, seen));
  };
  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i]!;
      const b = tasks[j]!;
      if (reaches(a.id, b.id) || reaches(b.id, a.id)) continue;
      const overlapping: string[] = [];
      for (const pa of a.ownedPaths) {
        for (const pb of b.ownedPaths) {
          if (pathsOverlap(pa, pb)) {
            if (!overlapping.includes(pa)) overlapping.push(pa);
            if (!overlapping.includes(pb)) overlapping.push(pb);
          }
        }
      }
      if (overlapping.length) {
        issues.push({
          id: `overlap:${a.id}:${b.id}`,
          kind: 'ownership-overlap',
          severity: 'high',
          taskIds: [a.id, b.id],
          paths: overlapping,
          summary: `"${a.title}" and "${b.title}" can run in parallel with overlapping file ownership.`,
          suggestion: 'Add a dependency to serialize them (child waits for merged parent commit), or narrow ownedPaths.',
        });
      }
    }
  }

  if (hasCycles) {
    issues.push({
      id: 'cycle',
      kind: 'dependency-cycle',
      severity: 'high',
      taskIds: tasks.map((t) => t.id),
      paths: [],
      summary: 'Circular dependency detected in task ordering.',
      suggestion: 'Remove a dependency edge so tasks form a valid execution DAG.',
    });
  }

  const unconfiguredVerifySteps: string[] = [];
  if (project?.verifyConfig) {
    if (!project.verifyConfig.typecheckCmd) unconfiguredVerifySteps.push('typecheck');
    if (!project.verifyConfig.testCmd) unconfiguredVerifySteps.push('test');
    if (!project.verifyConfig.buildCmd) unconfiguredVerifySteps.push('build');
  }
  if (unconfiguredVerifySteps.length) {
    issues.push({
      id: 'unconfigured-checks',
      kind: 'unconfigured-checks',
      severity: 'medium',
      taskIds: [],
      paths: [],
      summary: `Verification commands not configured: ${unconfiguredVerifySteps.join(', ')}.`,
      suggestion: 'Missing checks will mark verification Incomplete and require explicit human sign-off before merge.',
    });
  }

  return {
    missionId: mission.id,
    projectId: mission.projectId,
    waves,
    criticalPath,
    hasCycles,
    issues,
    simulatorTaskIds,
    unconfiguredVerifySteps,
    repoProfile: null,
    generatedAt: Date.now(),
  };
}

const issueKindLabel: Record<PlanPreviewIssue['kind'], string> = {
  'ownership-overlap': 'Ownership overlap',
  'broad-scope': 'Broad scope',
  'empty-scope': 'Missing scope',
  'duplicate-assignment': 'Duplicate assignment',
  'dependency-cycle': 'Dependency cycle',
  'missing-dependency': 'Missing dependency',
  'simulator-provider': 'Simulator provider',
  'unconfigured-checks': 'Unconfigured checks',
  'manual-criteria': 'Manual criteria',
  'missing-repo-path': 'Repo path mismatch',
  'unmerged-parent': 'Unmerged parent',
};

const severityTone = {
  high: 'bad',
  medium: 'warn',
  low: 'neutral',
} as const;

export const PlanPreviewPanel: React.FC<PlanPreviewPanelProps> = ({
  mission,
  project,
  tasks,
  providers,
  isViewer,
  onSelectTask,
  onEditTask,
  onNavigate,
}) => {
  const [preview, setPreview] = useState<PlanPreview | null>(null);
  const [source, setSource] = useState<'host' | 'fallback' | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const taskSignature = useMemo(
    () =>
      tasks
        .map((t) => `${t.id}:${t.updatedAt}:${t.providerId}:${t.ownedPaths.join(',')}:${t.dependsOn.join(',')}`)
        .join('|'),
    [tasks],
  );

  useEffect(() => {
    if (!tasks.length) {
      setPreview(null);
      setSource(null);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .planPreview(mission.id)
      .then((res) => {
        if (cancelled) return;
        setPreview(res);
        setSource('host');
      })
      .catch((err: Error) => {
        if (cancelled) return;
        const fallback = computeLocalFallbackPreview(mission, project, tasks, providers);
        setPreview(fallback);
        setSource('fallback');
        setError(err.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mission.id, taskSignature, reloadTick]);

  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const criticalSet = useMemo(() => new Set(preview?.criticalPath ?? []), [preview?.criticalPath]);

  if (!tasks.length) return null;

  const highCount = preview?.issues.filter((i) => i.severity === 'high').length ?? 0;
  const medCount = preview?.issues.filter((i) => i.severity === 'medium').length ?? 0;
  const repo = preview?.repoProfile ?? null;

  return (
    <Panel
      title={
        <>
          <Layers className="h-3.5 w-3.5 text-brand-light" />
          Safe plan preview
          {source === 'fallback' && (
            <Badge tone="warn" title={error ?? 'Host plan-preview endpoint unavailable'}>
              Local fallback
            </Badge>
          )}
          {preview && (
            <span className="text-[11px] font-normal text-fg-faint">
              {preview.waves.length} wave{preview.waves.length === 1 ? '' : 's'}
              {highCount > 0 && ` · ${highCount} blocking`}
              {medCount > 0 && ` · ${medCount} warning${medCount === 1 ? '' : 's'}`}
            </span>
          )}
        </>
      }
      actions={
        <Button
          size="sm"
          variant="ghost"
          icon={<RefreshCw className={cx('h-3 w-3', loading && 'animate-spin')} />}
          onClick={() => setReloadTick((n) => n + 1)}
          disabled={loading}
        >
          Re-analyze
        </Button>
      }
    >
      {loading && !preview ? (
        <p className="flex items-center gap-2 px-4 py-5 text-[12.5px] text-fg-subtle">
          <Spinner /> Analyzing dependencies, file ownership, and repository checks…
        </p>
      ) : preview ? (
        <div className="divide-y divide-line">
          {source === 'fallback' && (
            <div className="flex items-start gap-2 bg-warn/[0.06] px-4 py-2 text-[12px] text-fg-muted">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warn" />
              <span>
                Client-side fallback preview computed from current task data only (host endpoint unavailable
                {error ? `: ${error}` : ''}). Repository path existence checks require the host.
              </span>
            </div>
          )}

          {/* Repo awareness summary */}
          {repo && (
            <div className="flex flex-wrap items-start justify-between gap-3 bg-canvas/30 px-4 py-3 text-[12px]">
              <div className="space-y-1">
                <div className="flex items-center gap-1.5 font-medium text-fg-muted">
                  <FolderSearch className="h-3.5 w-3.5 text-brand-light" />
                  Repository profile
                  <span className="mono text-[11px] font-normal text-fg-faint">
                    {repo.fileCount} files{repo.truncated ? '+' : ''}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {repo.ecosystems.map((e) => (
                    <Badge key={e} tone="run" className="h-[18px] text-[10px]">
                      {e}
                    </Badge>
                  ))}
                  {repo.languages.slice(0, 5).map((l) => (
                    <Badge key={l} tone="neutral" className="h-[18px] text-[10px]">
                      {l}
                    </Badge>
                  ))}
                  {repo.ecosystems.length === 0 && repo.languages.length === 0 && (
                    <span className="text-fg-subtle">No ecosystems detected</span>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 mono text-[11px] text-fg-subtle">
                <span>typecheck: {repo.detectedCommands.typecheckCmd ?? 'not set'}</span>
                <span>test: {repo.detectedCommands.testCmd ?? 'not set'}</span>
                <span>build: {repo.detectedCommands.buildCmd ?? 'not set'}</span>
              </div>
            </div>
          )}

          {/* Execution waves */}
          <div className="px-4 py-3.5">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11.5px] font-medium text-fg-muted">Deterministic execution waves</div>
              <span className="flex items-center gap-1.5 text-[11.5px] text-fg-subtle">
                <GitBranch className="h-3 w-3 text-fg-faint" />
                Child tasks wait for merged parent commits before creating worktrees.
              </span>
            </div>

            <div className="grid gap-2.5 md:grid-cols-2 xl:grid-cols-3">
              {preview.waves.map((wave) => (
                <div key={wave.wave} className="rounded-md border border-line bg-canvas/50 p-2.5">
                  <div className="mb-2 flex items-center justify-between text-[11px] font-medium uppercase tracking-[0.06em] text-fg-subtle">
                    <span>{wave.wave === 1 ? 'Wave 1 · Starts immediately' : `Wave ${wave.wave} · After Wave ${wave.wave - 1}`}</span>
                    <span className="mono tabular-nums text-fg-faint">{wave.taskIds.length}</span>
                  </div>
                  <ul className="space-y-1.5">
                    {wave.taskIds.map((id) => {
                      const t = byId.get(id);
                      if (!t) return null;
                      const provider = providers.find((p) => p.id === t.providerId);
                      const isSim = isSimulatorProvider(t.providerId, providers);
                      const onCritical = criticalSet.has(id) && preview.criticalPath.length > 1;
                      return (
                        <li
                          key={id}
                          className="flex flex-col gap-1 rounded border border-line bg-surface px-2.5 py-2"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => onSelectTask(t.id)}
                              className="min-w-0 flex-1 text-left text-[12.5px] font-medium leading-snug text-fg hover:underline"
                            >
                              {t.title}
                            </button>
                            {!isViewer && (
                              <button
                                type="button"
                                aria-label={`Edit ${t.title}`}
                                onClick={() => onEditTask(t)}
                                className="shrink-0 text-fg-faint hover:text-fg"
                              >
                                <Pencil className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                            {isSim ? (
                              <SimulatorBadge label={`${provider?.name ?? t.providerId} · SIMULATED`} />
                            ) : (
                              <span className="inline-flex items-center gap-1.5">
                                <span className="mono text-[10.5px] font-medium text-fg-muted">{t.providerId}</span>
                                <ReadinessBadge provider={provider} />
                              </span>
                            )}
                            {onCritical && (
                              <Badge tone="neutral" className="h-[18px] text-[10px]">
                                Critical path
                              </Badge>
                            )}
                          </div>
                          <div className="truncate mono text-[10.5px] text-fg-subtle" title={t.ownedPaths.join(', ')}>
                            {t.ownedPaths.length ? t.ownedPaths.join(', ') : <span className="text-warn">no scope</span>}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>

            {preview.criticalPath.length > 1 && (
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-fg-subtle">
                <span className="font-medium text-fg-muted">Longest dependency chain:</span>
                {preview.criticalPath.map((id, idx) => (
                  <React.Fragment key={id}>
                    {idx > 0 && <ArrowRight className="h-3 w-3 text-fg-faint" />}
                    <button
                      type="button"
                      onClick={() => onSelectTask(id)}
                      className="text-fg-muted underline decoration-line-strong underline-offset-2 hover:text-fg"
                    >
                      {byId.get(id)?.title ?? id}
                    </button>
                  </React.Fragment>
                ))}
              </div>
            )}
          </div>

          {/* Issues & warnings */}
          <div className="px-4 py-3.5">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="text-[11.5px] font-medium text-fg-muted">
                Preflight checks &amp; warnings{' '}
                <span className="text-fg-faint">{preview.issues.length}</span>
              </div>
              {preview.issues.some((i) => i.kind === 'ownership-overlap') && (
                <button
                  type="button"
                  onClick={() => onNavigate('conflicts')}
                  className="inline-flex items-center gap-1 text-[11.5px] font-medium text-brand-light hover:underline"
                >
                  Open Conflicts <ChevronRight className="h-3 w-3" />
                </button>
              )}
            </div>

            {preview.issues.length === 0 ? (
              <p className="rounded-md border border-ok/25 bg-ok/[0.06] px-3 py-2 text-[12px] text-fg-muted">
                No ownership overlaps, dependency cycles, or unconfigured verification steps detected.
              </p>
            ) : (
              <ul className="divide-y divide-line overflow-hidden rounded-md border border-line">
                {preview.issues.map((issue) => (
                  <li key={issue.id} className="space-y-1.5 bg-canvas/40 px-3 py-2.5 text-[12px]">
                    <div className="flex flex-wrap items-center gap-2">
                      {issue.severity === 'high' ? (
                        <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-bad" aria-hidden="true" />
                      ) : (
                        <AlertTriangle
                          className={cx('h-3.5 w-3.5 shrink-0', issue.severity === 'medium' ? 'text-warn' : 'text-fg-subtle')}
                          aria-hidden="true"
                        />
                      )}
                      <Badge tone={severityTone[issue.severity]} className="h-[18px] text-[10px]">
                        {issue.severity} · {issueKindLabel[issue.kind] ?? issue.kind}
                      </Badge>
                      <span className="font-medium text-fg">{issue.summary}</span>
                    </div>
                    {issue.paths.length > 0 && (
                      <div className="flex flex-wrap gap-1 pl-5">
                        {issue.paths.map((p) => (
                          <PathChip key={p} path={p} tone={issue.severity === 'high' ? 'bad' : 'default'} />
                        ))}
                      </div>
                    )}
                    <p className="pl-5 text-[11.5px] leading-relaxed text-fg-subtle">{issue.suggestion}</p>
                    {issue.taskIds.length > 0 && !isViewer && (
                      <div className="flex flex-wrap gap-2 pl-5 pt-0.5">
                        {issue.taskIds.slice(0, 3).map((tid) => {
                          const t = byId.get(tid);
                          if (!t) return null;
                          return (
                            <button
                              key={tid}
                              type="button"
                              onClick={() => onEditTask(t)}
                              className="inline-flex items-center gap-1 rounded border border-line-strong bg-surface px-2 py-0.5 text-[11px] text-fg-muted hover:bg-hover hover:text-fg"
                            >
                              <Pencil className="h-2.5 w-2.5" /> Edit {t.title}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </Panel>
  );
};
