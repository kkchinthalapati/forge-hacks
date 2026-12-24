import { existsSync } from 'node:fs';
import path from 'node:path';
import type {
  Mission,
  PlanPreview,
  PlanPreviewIssue,
  PlanPreviewWave,
  ProviderInfo,
  RepoProfile,
  Task,
  VerifyConfig,
} from '@forge/protocol';
import { normalizeRelPath } from '../fs/pathGuard.ts';
import { pathsOverlap } from '../git/gitService.ts';
import { findBlockedByUnmergedParents, orderTasksIntoWaves } from './scheduler.ts';

export interface BuildPlanPreviewInput {
  mission?: Pick<Mission, 'id' | 'projectId'> | null;
  tasks: readonly Task[];
  providers?: readonly ProviderInfo[];
  repoProfile?: RepoProfile | null;
  verifyConfig?: Partial<VerifyConfig> | null;
}

function isBroadScope(raw: string): boolean {
  const norm = normalizeRelPath(raw.trim());
  return !norm || norm === '.' || norm === '*' || norm === '**' || norm === '/*';
}

function isSimulatorTask(task: Task, providerById: Map<string, ProviderInfo>): boolean {
  if (task.providerId === 'simulator') return true;
  const info = providerById.get(task.providerId);
  return Boolean(info && (info.kind === 'simulator' || info.isSimulator));
}

function computeAncestorMap(tasks: readonly Task[]): Map<string, Set<string>> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const memo = new Map<string, Set<string>>();

  const visit = (id: string, visiting: Set<string>): Set<string> => {
    const cached = memo.get(id);
    if (cached) return cached;
    if (visiting.has(id)) return new Set();
    visiting.add(id);
    const out = new Set<string>();
    const task = byId.get(id);
    if (task) {
      for (const depId of task.dependsOn) {
        if (!byId.has(depId)) continue;
        out.add(depId);
        for (const anc of visit(depId, visiting)) out.add(anc);
      }
    }
    visiting.delete(id);
    memo.set(id, out);
    return out;
  };

  for (const t of tasks) visit(t.id, new Set());
  return memo;
}

function pathExistsInRepo(rawPath: string, repoProfile: RepoProfile): boolean {
  const norm = normalizeRelPath(rawPath.trim());
  if (!norm || norm === '.') return true;
  // Glob patterns cannot be verified as a single literal path; check static prefix.
  const segs = norm.split('/');
  const literal: string[] = [];
  for (const seg of segs) {
    if (seg.includes('*') || seg.includes('?')) break;
    literal.push(seg);
  }
  const check = literal.join('/');
  if (!check) return true;

  if (repoProfile.rootPath && existsSync(repoProfile.rootPath)) {
    return existsSync(path.join(repoProfile.rootPath, check));
  }

  return (
    repoProfile.topLevelDirs.some((d) => d === check || d.startsWith(`${check}/`) || check.startsWith(`${d}/`)) ||
    repoProfile.sourceDirs.some((d) => d === check || d.startsWith(`${check}/`)) ||
    repoProfile.testDirs.some((d) => d === check || d.startsWith(`${check}/`)) ||
    repoProfile.candidatePaths.some((p) => p === check || p.startsWith(`${check}/`))
  );
}

/**
 * Deterministic, side-effect-free analysis of a mission plan BEFORE agents launch.
 * Never invents test outcomes, costs, or confidence scores.
 */
export function buildPlanPreview(input: BuildPlanPreviewInput): PlanPreview {
  const tasks = input.tasks.filter((t) => t.status !== 'cancelled');
  const missionId = input.mission?.id ?? tasks[0]?.missionId ?? '';
  const projectId = input.mission?.projectId ?? tasks[0]?.projectId ?? '';
  const providerById = new Map((input.providers ?? []).map((p) => [p.id, p]));
  const issues: PlanPreviewIssue[] = [];
  let issueSeq = 0;
  const pushIssue = (issue: Omit<PlanPreviewIssue, 'id'>) => {
    issueSeq += 1;
    issues.push({ id: `plan-issue-${issueSeq}`, ...issue });
  };

  // 1. Dependency waves, cycles, missing refs, critical path
  const ordering = orderTasksIntoWaves(tasks);
  const waves: PlanPreviewWave[] = ordering.waves.map((taskIds, index) => ({
    wave: index + 1,
    taskIds,
  }));
  const hasCycles = ordering.cycleTaskIds.length > 0;
  const byId = new Map(tasks.map((t) => [t.id, t]));

  if (hasCycles) {
    pushIssue({
      kind: 'dependency-cycle',
      severity: 'high',
      taskIds: ordering.cycleTaskIds,
      paths: [],
      summary: `Dependency cycle detected involving ${ordering.cycleTaskIds.map((id) => byId.get(id)?.title ?? id.slice(0, 8)).join(', ')}.`,
      suggestion: 'Remove or reorder a dependency edge so the task graph is acyclic before approving.',
    });
  }

  for (const m of ordering.missingDeps) {
    const task = byId.get(m.taskId);
    pushIssue({
      kind: 'missing-dependency',
      severity: 'high',
      taskIds: [m.taskId],
      paths: [],
      summary: `Task "${task?.title ?? m.taskId.slice(0, 8)}" depends on missing task ID "${m.missingDepId}".`,
      suggestion: 'Remove the broken dependency reference or restore the prerequisite task.',
    });
  }

  // 2. Unmerged parent warnings (for active/queued plans)
  for (const blocked of findBlockedByUnmergedParents(tasks)) {
    pushIssue({
      kind: 'unmerged-parent',
      severity: 'medium',
      taskIds: [blocked.taskId, ...blocked.unmergedParents.map((p) => p.taskId)],
      paths: [],
      summary: `"${blocked.taskTitle}" cannot safely start until parent merges: ${blocked.unmergedParents.map((p) => `${p.title} (${p.status})`).join(', ')}.`,
      suggestion: 'Merge the parent task into the default branch before launching this child worktree.',
    });
  }

  // 3. Per-task checks: broad/empty scopes, simulator provider, manual criteria, missing repo paths
  const simulatorTaskIds: string[] = [];
  for (const task of tasks) {
    if (!task.ownedPaths.length) {
      pushIssue({
        kind: 'empty-scope',
        severity: 'medium',
        taskIds: [task.id],
        paths: [],
        summary: `Task "${task.title}" has no declared ownedPaths (unrestricted scope).`,
        suggestion: 'Assign explicit file or directory prefixes so parallel tasks cannot collide silently.',
      });
    } else {
      const broad = task.ownedPaths.filter(isBroadScope);
      if (broad.length) {
        pushIssue({
          kind: 'broad-scope',
          severity: 'medium',
          taskIds: [task.id],
          paths: broad,
          summary: `Task "${task.title}" uses overly broad scope (${broad.join(', ')}), which overlaps all other tasks.`,
          suggestion: 'Narrow ownedPaths to specific directories or files.',
        });
      }
    }

    if (isSimulatorTask(task, providerById)) {
      simulatorTaskIds.push(task.id);
      pushIssue({
        kind: 'simulator-provider',
        severity: 'medium',
        taskIds: [task.id],
        paths: [],
        summary: `Task "${task.title}" is assigned to the Local Simulator (demo runner, not a real AI model).`,
        suggestion: 'Switch to an installed CLI provider (e.g., Claude, Codex, Gemini) for real code changes, or keep simulator explicitly for offline testing.',
      });
    } else if (!task.providerId || task.providerId === 'unassigned') {
      pushIssue({
        kind: 'simulator-provider',
        severity: 'high',
        taskIds: [task.id],
        paths: [],
        summary: `Task "${task.title}" has no provider assigned because no real CLI provider was selected.`,
        suggestion: 'Install and select a real CLI provider, or explicitly opt into the Local Simulator for demo testing.',
      });
    }

    const manualCriteria = task.acceptanceCriteria.filter((c) => !c.command && !c.expectFile);
    if (manualCriteria.length) {
      pushIssue({
        kind: 'manual-criteria',
        severity: 'low',
        taskIds: [task.id],
        paths: [],
        summary: `Task "${task.title}" has ${manualCriteria.length} manual acceptance ${manualCriteria.length === 1 ? 'criterion' : 'criteria'} without automated command or file checks.`,
        suggestion: 'Attach a verification command or plan to provide explicit human sign-off during Mission Review.',
      });
    }

    if (input.repoProfile) {
      const missingPaths = task.ownedPaths
        .filter((p) => !isBroadScope(p) && !pathExistsInRepo(p, input.repoProfile!));
      if (missingPaths.length) {
        pushIssue({
          kind: 'missing-repo-path',
          severity: 'low',
          taskIds: [task.id],
          paths: missingPaths,
          summary: `Scope path(s) in "${task.title}" do not currently exist in the repository: ${missingPaths.join(', ')} (new file/dir or stale path).`,
          suggestion: 'Confirm these are intended new paths to create, or update ownedPaths to match actual repository files.',
        });
      }
    }
  }

  // 4. Pairwise ownership overlaps & duplicate assignments across parallel tasks
  const ancestors = computeAncestorMap(tasks);
  for (let i = 0; i < tasks.length; i++) {
    const a = tasks[i]!;
    for (let j = i + 1; j < tasks.length; j++) {
      const b = tasks[j]!;
      const serialized = ancestors.get(a.id)?.has(b.id) || ancestors.get(b.id)?.has(a.id);

      const sharedAssignment =
        (a.worktreeName && b.worktreeName && a.worktreeName === b.worktreeName) ||
        (a.sessionId && b.sessionId && a.sessionId === b.sessionId) ||
        (a.title.trim().toLowerCase() === b.title.trim().toLowerCase() &&
          a.ownedPaths.join('|') === b.ownedPaths.join('|') &&
          a.ownedPaths.length > 0);
      if (sharedAssignment) {
        pushIssue({
          kind: 'duplicate-assignment',
          severity: 'high',
          taskIds: [a.id, b.id],
          paths: [...new Set([...a.ownedPaths, ...b.ownedPaths])],
          summary: `Duplicate assignment detected between "${a.title}" and "${b.title}".`,
          suggestion: 'Give each task a distinct scope, worktree, and session, or remove the duplicate task.',
        });
      }

      if (serialized) continue;
      if (!a.ownedPaths.length || !b.ownedPaths.length) continue;

      const overlaps: string[] = [];
      for (const pa of a.ownedPaths) {
        for (const pb of b.ownedPaths) {
          if (pathsOverlap(pa, pb)) {
            overlaps.push(pa === pb ? pa : `${pa} <-> ${pb}`);
          }
        }
      }
      if (overlaps.length) {
        const unique = [...new Set(overlaps)];
        pushIssue({
          kind: 'ownership-overlap',
          severity: 'high',
          taskIds: [a.id, b.id],
          paths: unique,
          summary: `Parallel tasks "${a.title}" and "${b.title}" have overlapping ownedPaths: ${unique.join(', ')}.`,
          suggestion: `Serialize "${b.title}" behind "${a.title}" (add dependency) or narrow each task's ownedPaths so they are disjoint.`,
        });
      }
    }
  }

  // 5. Unconfigured verification checks
  const unconfiguredVerifySteps: string[] = [];
  const cfg = input.verifyConfig ?? input.repoProfile?.detectedCommands ?? null;
  if (cfg) {
    if (!cfg.typecheckCmd) unconfiguredVerifySteps.push('typecheck');
    if (!cfg.testCmd) unconfiguredVerifySteps.push('test');
    if (!cfg.buildCmd) unconfiguredVerifySteps.push('build');
    if (unconfiguredVerifySteps.length) {
      pushIssue({
        kind: 'unconfigured-checks',
        severity: unconfiguredVerifySteps.length === 3 ? 'medium' : 'low',
        taskIds: [],
        paths: [],
        summary: `Verification commands not configured for: ${unconfiguredVerifySteps.join(', ')}. Verification will report incomplete rather than passed when automated checks are missing.`,
        suggestion: 'Configure real test/typecheck/build commands in project settings, or expect explicit human sign-off before merge.',
      });
    }
  }

  return {
    missionId,
    projectId,
    waves,
    criticalPath: ordering.criticalPath,
    hasCycles,
    issues,
    simulatorTaskIds,
    unconfiguredVerifySteps,
    repoProfile: input.repoProfile ?? null,
    generatedAt: Date.now(),
  };
}
