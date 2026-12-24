import type { Task } from '@forge/protocol';

const PRIORITY_RANK: Record<Task['priority'], number> = {
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3,
};

export type TaskWithPrerequisite = Task & {
  prerequisiteCommit?: string | null;
};

export interface DependencyWaitReason {
  taskId: string;
  title: string;
  status: Task['status'] | 'missing';
  reason: string;
}

export interface DependencyCheckOptions {
  /**
   * When false (default), a dependency is ONLY satisfied once the parent has
   * `status === 'done'` AND a recorded `mergedCommit` so that a child worktree
   * branched from `defaultBranch` actually receives the parent's changes.
   *
   * When true, a parent in `review` (or `done` without `mergedCommit`) is
   * considered satisfied if the caller explicitly supplies/uses its
   * prerequisite commit/branch instead of `defaultBranch`.
   */
  allowUnmergedBase?: boolean;
}

export interface DependencyCheckResult {
  satisfied: boolean;
  waitingOn: DependencyWaitReason[];
  prerequisiteCommit: string | null;
}

/**
 * Evaluates whether all dependencies of `task` are satisfied before launching
 * or running a child worktree.
 */
export function checkDependencies(
  task: Pick<Task, 'dependsOn'>,
  taskMapOrList: Map<string, TaskWithPrerequisite> | readonly TaskWithPrerequisite[],
  options: DependencyCheckOptions = {},
): DependencyCheckResult {
  const allowUnmergedBase = options.allowUnmergedBase === true;
  const taskMap = taskMapOrList instanceof Map
    ? taskMapOrList
    : new Map(taskMapOrList.map((t) => [t.id, t]));

  const waitingOn: DependencyWaitReason[] = [];
  let prerequisiteCommit: string | null = null;

  for (const depId of task.dependsOn) {
    const dep = taskMap.get(depId);
    if (!dep) {
      waitingOn.push({
        taskId: depId,
        title: depId.slice(0, 8),
        status: 'missing',
        reason: `dependency task "${depId}" does not exist in this mission/project`,
      });
      continue;
    }

    if (dep.status === 'done' && dep.mergedCommit) {
      prerequisiteCommit = dep.mergedCommit;
      continue;
    }

    if (dep.status === 'review') {
      if (allowUnmergedBase && (dep.prerequisiteCommit || dep.mergedCommit)) {
        prerequisiteCommit = dep.mergedCommit ?? dep.prerequisiteCommit ?? prerequisiteCommit;
        continue;
      }
      waitingOn.push({
        taskId: dep.id,
        title: dep.title,
        status: dep.status,
        reason: 'waiting for parent merge so child worktree receives its changes',
      });
      continue;
    }

    if (dep.status === 'done' && !dep.mergedCommit) {
      if (allowUnmergedBase && dep.prerequisiteCommit) {
        prerequisiteCommit = dep.prerequisiteCommit;
        continue;
      }
      waitingOn.push({
        taskId: dep.id,
        title: dep.title,
        status: dep.status,
        reason: 'parent task is done but has no recorded mergedCommit; verify default branch contains its changes before starting child',
      });
      continue;
    }

    waitingOn.push({
      taskId: dep.id,
      title: dep.title,
      status: dep.status,
      reason: `waiting for parent task (currently "${dep.status}") to complete and merge`,
    });
  }

  return {
    satisfied: waitingOn.length === 0,
    waitingOn,
    prerequisiteCommit,
  };
}

export interface WaveOrderingResult {
  /** Topologically ordered execution waves of task IDs. */
  waves: string[][];
  /** Longest dependency chain (critical path) of task IDs. */
  criticalPath: string[];
  /** Task IDs that could not be placed due to dependency cycles. */
  cycleTaskIds: string[];
  /** Missing dependency references found across tasks. */
  missingDeps: Array<{ taskId: string; missingDepId: string }>;
}

/**
 * Computes deterministic topological execution waves, detects dependency cycles,
 * flags missing dependency references, and identifies the longest dependency
 * chain (critical path).
 */
export function orderTasksIntoWaves(tasks: readonly Task[]): WaveOrderingResult {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const missingDeps: Array<{ taskId: string; missingDepId: string }> = [];
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  const validParents = new Map<string, string[]>();

  for (const t of tasks) {
    inDegree.set(t.id, 0);
    children.set(t.id, []);
    validParents.set(t.id, []);
  }

  for (const t of tasks) {
    const uniqueDeps = [...new Set(t.dependsOn)];
    for (const depId of uniqueDeps) {
      if (!byId.has(depId)) {
        missingDeps.push({ taskId: t.id, missingDepId: depId });
        continue;
      }
      if (depId === t.id) {
        // Self-cycle keeps inDegree > 0 so task lands in cycleTaskIds.
        inDegree.set(t.id, (inDegree.get(t.id) ?? 0) + 1);
        validParents.get(t.id)!.push(depId);
        continue;
      }
      inDegree.set(t.id, (inDegree.get(t.id) ?? 0) + 1);
      children.get(depId)!.push(t.id);
      validParents.get(t.id)!.push(depId);
    }
  }

  const sortIds = (ids: string[]) =>
    ids.sort((a, b) => {
      const ta = byId.get(a)!;
      const tb = byId.get(b)!;
      return (PRIORITY_RANK[ta.priority] - PRIORITY_RANK[tb.priority]) || ta.title.localeCompare(tb.title) || a.localeCompare(b);
    });

  const waves: string[][] = [];
  const placed = new Set<string>();
  let frontier = sortIds([...inDegree.entries()].filter(([, deg]) => deg === 0).map(([id]) => id));

  while (frontier.length > 0) {
    waves.push(frontier);
    const next: string[] = [];
    for (const id of frontier) {
      placed.add(id);
      for (const childId of children.get(id) ?? []) {
        const nextDeg = (inDegree.get(childId) ?? 0) - 1;
        inDegree.set(childId, nextDeg);
        if (nextDeg === 0) next.push(childId);
      }
    }
    frontier = sortIds(next);
  }

  const cycleTaskIds = tasks.filter((t) => !placed.has(t.id)).map((t) => t.id).sort();

  // Longest-path DP over acyclic placed nodes
  const bestLen = new Map<string, number>();
  const bestPrev = new Map<string, string | null>();
  for (const wave of waves) {
    for (const id of wave) {
      let maxPrevLen = 0;
      let prevId: string | null = null;
      for (const p of validParents.get(id) ?? []) {
        if (!placed.has(p)) continue;
        const len = bestLen.get(p) ?? 0;
        if (len > maxPrevLen) {
          maxPrevLen = len;
          prevId = p;
        }
      }
      bestLen.set(id, maxPrevLen + 1);
      bestPrev.set(id, prevId);
    }
  }

  let tail: string | null = null;
  let best = 0;
  for (const [id, len] of bestLen.entries()) {
    if (len > best) {
      best = len;
      tail = id;
    }
  }
  const criticalPath: string[] = [];
  while (tail) {
    criticalPath.push(tail);
    tail = bestPrev.get(tail) ?? null;
  }
  criticalPath.reverse();

  return { waves, criticalPath, cycleTaskIds, missingDeps };
}

export interface BlockedByUnmergedParent {
  taskId: string;
  taskTitle: string;
  taskStatus: Task['status'];
  unmergedParents: DependencyWaitReason[];
}

/**
 * Finds tasks that depend on at least one parent currently in `review` or `done`
 * without a recorded `mergedCommit`.
 */
export function findBlockedByUnmergedParents(
  tasks: readonly TaskWithPrerequisite[],
): BlockedByUnmergedParent[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const result: BlockedByUnmergedParent[] = [];
  for (const task of tasks) {
    if (task.status === 'done' || task.status === 'cancelled') continue;
    const unmergedParents: DependencyWaitReason[] = [];
    for (const depId of task.dependsOn) {
      const dep = byId.get(depId);
      if (!dep) continue;
      if (dep.status === 'review') {
        unmergedParents.push({
          taskId: dep.id,
          title: dep.title,
          status: dep.status,
          reason: 'waiting for parent merge so child worktree receives its changes',
        });
      } else if (dep.status === 'done' && !dep.mergedCommit) {
        unmergedParents.push({
          taskId: dep.id,
          title: dep.title,
          status: dep.status,
          reason: 'parent task is done but has no recorded mergedCommit; verify default branch contains its changes before starting child',
        });
      }
    }
    if (unmergedParents.length) {
      result.push({
        taskId: task.id,
        taskTitle: task.title,
        taskStatus: task.status,
        unmergedParents,
      });
    }
  }
  return result;
}

/**
 * Returns queued tasks whose dependencies are satisfied under the given options,
 * ordered deterministically by priority then creation time.
 */
export function getReadyTasks(
  tasks: readonly TaskWithPrerequisite[],
  options: DependencyCheckOptions = {},
): TaskWithPrerequisite[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return tasks
    .filter((t) => t.status === 'queued' && checkDependencies(t, byId, options).satisfied)
    .sort((a, b) => (PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]) || (a.createdAt - b.createdAt));
}
