import { randomUUID } from 'node:crypto';
import type { ConflictRecord, Task } from '@forge/protocol';
import { pathsOverlap } from '../git/gitService.ts';

const ACTIVE_OR_PLANNED = new Set<Task['status']>([
  'draft',
  'pending-approval',
  'queued',
  'running',
  'verifying',
  'repair',
  'review',
  'blocked',
]);

export interface DetectedConflict {
  key: string;
  kind: ConflictRecord['kind'];
  severity: ConflictRecord['severity'];
  taskIds: string[];
  paths: string[];
  summary: string;
  suggestion: string;
}

/**
 * Pure conflict-detection engine. Evaluates active/planned tasks and live git
 * worktree diffs to surface ownership collisions, duplicate assignments,
 * live diff overlaps, and unsatisfied dependency states.
 */
export function detectConflicts(
  tasks: Task[],
  liveChangesByTask: Map<string, string[]> = new Map(),
  mainDirtyFiles: string[] = [],
): DetectedConflict[] {
  const results: DetectedConflict[] = [];
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const active = tasks.filter((t) => ACTIVE_OR_PLANNED.has(t.status));

  for (let i = 0; i < active.length; i++) {
    const a = active[i]!;
    // Unsatisfied dependency check for running/queued tasks
    if (a.status === 'running' || a.status === 'repair') {
      for (const depId of a.dependsOn) {
        const dep = taskById.get(depId);
        if (!dep || (dep.status !== 'review' && dep.status !== 'done')) {
          results.push({
            key: `dep:${a.id}:${depId}`,
            kind: 'dependency-unsatisfied',
            severity: 'high',
            taskIds: dep ? [a.id, dep.id] : [a.id],
            paths: [],
            summary: `"${a.title}" is active before dependency "${dep?.title ?? depId.slice(0, 8)}" reached review/done.`,
            suggestion: 'Pause or serialize the dependent task until its prerequisite passes verification.',
          });
        }
      }
    }

    for (let j = i + 1; j < active.length; j++) {
      const b = active[j]!;
      // Ignore intentional sequential dependency pairs for planned ownership conflict
      const serialized = a.dependsOn.includes(b.id) || b.dependsOn.includes(a.id);

      // 1. Overlapping declared file ownership
      const overlappingOwned: string[] = [];
      for (const pa of a.ownedPaths) {
        for (const pb of b.ownedPaths) {
          if (pathsOverlap(pa, pb)) overlappingOwned.push(pa === pb ? pa : `${pa} <-> ${pb}`);
        }
      }
      if (overlappingOwned.length && !serialized) {
        const pairKey = [a.id, b.id].sort().join(':');
        results.push({
          key: `own:${pairKey}`,
          kind: 'file-ownership',
          severity: (a.status === 'running' || b.status === 'running') ? 'high' : 'medium',
          taskIds: [a.id, b.id],
          paths: [...new Set(overlappingOwned)],
          summary: `Overlapping ownership between "${a.title}" and "${b.title}" on ${[...new Set(overlappingOwned)].join(', ')}.`,
          suggestion: 'Serialize one task behind the other via dependency, or narrow each task’s owned paths.',
        });
      }

      // 2. Duplicate assignment (same worktree or same title+scope)
      if (
        (a.worktreeName && b.worktreeName && a.worktreeName === b.worktreeName) ||
        (a.sessionId && b.sessionId && a.sessionId === b.sessionId)
      ) {
        const pairKey = [a.id, b.id].sort().join(':');
        results.push({
          key: `dup:${pairKey}`,
          kind: 'duplicate-assignment',
          severity: 'high',
          taskIds: [a.id, b.id],
          paths: [],
          summary: `"${a.title}" and "${b.title}" share the same worktree or active session.`,
          suggestion: 'Assign each concurrent task to its own isolated worktree and session.',
        });
      }

      // 3. Live git diff overlap across isolated worktrees
      const filesA = liveChangesByTask.get(a.id) ?? [];
      const filesB = liveChangesByTask.get(b.id) ?? [];
      const liveOverlap = filesA.filter((f) => filesB.includes(f));
      if (liveOverlap.length) {
        const pairKey = [a.id, b.id].sort().join(':');
        results.push({
          key: `diff:${pairKey}`,
          kind: 'live-diff',
          severity: 'high',
          taskIds: [a.id, b.id],
          paths: liveOverlap,
          summary: `Active worktrees for "${a.title}" and "${b.title}" both modified ${liveOverlap.join(', ')}.`,
          suggestion: 'Review and merge one branch first, then rebase or repair the second task.',
        });
      }
    }

    // 4. Overlap with uncommitted changes on main working tree
    const taskFiles = liveChangesByTask.get(a.id) ?? [];
    const mainOverlap = taskFiles.filter((f) => mainDirtyFiles.includes(f));
    if (mainOverlap.length) {
      results.push({
        key: `main:${a.id}`,
        kind: 'live-diff',
        severity: 'medium',
        taskIds: [a.id],
        paths: mainOverlap,
        summary: `Task "${a.title}" touches ${mainOverlap.join(', ')}, which also has uncommitted edits in the main workspace.`,
        suggestion: 'Commit or stash main workspace edits before merging this task.',
      });
    }
  }

  return results;
}

export function reconcileConflicts(
  projectId: string,
  missionId: string | null,
  existing: ConflictRecord[],
  detected: DetectedConflict[],
): ConflictRecord[] {
  const now = Date.now();
  const bySignature = new Map<string, ConflictRecord>();
  for (const c of existing) {
    const sig = `${c.kind}:${[...c.taskIds].sort().join(',')}`;
    bySignature.set(sig, c);
  }

  const out: ConflictRecord[] = [];
  const activeSigs = new Set<string>();

  for (const d of detected) {
    const sig = `${d.kind}:${[...d.taskIds].sort().join(',')}`;
    activeSigs.add(sig);
    const prev = bySignature.get(sig);
    if (prev && prev.status === 'dismissed') {
      continue;
    }
    if (prev) {
      out.push({
        ...prev,
        severity: d.severity,
        status: 'open',
        paths: d.paths,
        summary: d.summary,
        suggestion: d.suggestion,
        updatedAt: now,
      });
    } else {
      out.push({
        id: randomUUID(),
        projectId,
        missionId,
        kind: d.kind,
        severity: d.severity,
        status: 'open',
        taskIds: d.taskIds,
        paths: d.paths,
        summary: d.summary,
        suggestion: d.suggestion,
        resolution: null,
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  for (const prev of existing) {
    const sig = `${prev.kind}:${[...prev.taskIds].sort().join(',')}`;
    if (prev.status === 'open' && !activeSigs.has(sig)) {
      out.push({
        ...prev,
        status: 'resolved',
        resolution: prev.resolution ?? 'Automatically cleared — no longer detected.',
        updatedAt: now,
      });
    }
  }

  return out;
}
