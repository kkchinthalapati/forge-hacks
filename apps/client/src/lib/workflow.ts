import type { ConflictRecord, Mission, Task } from '@forge/protocol';

export type NavView =
  | 'mission'
  | 'graph'
  | 'conflicts'
  | 'review'
  | 'replay'
  | 'fleet'
  | 'hooks'
  | 'context'
  | 'collab'
  | 'workbench'
  | 'agents-auto'
  | 'design-browser'
  | 'plugins'
  | 'ssh';

export interface PipelineCounts {
  planned: number;
  waiting: number;
  running: number;
  verifying: number;
  ready: number;
  merged: number;
  attention: number;
  total: number;
}

export function pipelineCounts(tasks: Task[]): PipelineCounts {
  const c: PipelineCounts = { planned: 0, waiting: 0, running: 0, verifying: 0, ready: 0, merged: 0, attention: 0, total: tasks.length };
  for (const t of tasks) {
    switch (t.status) {
      case 'draft':
      case 'pending-approval':
        c.planned++;
        break;
      case 'queued':
        c.waiting++;
        break;
      case 'running':
        c.running++;
        break;
      case 'verifying':
      case 'repair':
        c.verifying++;
        break;
      case 'review':
        c.ready++;
        break;
      case 'done':
        c.merged++;
        break;
      case 'failed':
      case 'blocked':
        c.attention++;
        break;
      default:
        break;
    }
  }
  return c;
}

export type NextAction =
  | { kind: 'needs'; title: string; body: string }
  | { kind: 'approve'; title: string; body: string }
  | { kind: 'conflicts'; title: string; body: string }
  | { kind: 'merge'; title: string; body: string; taskId: string }
  | { kind: 'attention'; title: string; body: string; taskId: string }
  | { kind: 'watch'; title: string; body: string }
  | { kind: 'done'; title: string; body: string }
  | { kind: 'empty'; title: string; body: string };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The single most useful thing the human can do next for this mission. */
export function nextAction(mission: Mission, tasks: Task[], openConflicts: ConflictRecord[], pausedCount = 0): NextAction {
  const c = pipelineCounts(tasks);

  if (!tasks.length) {
    return { kind: 'empty', title: 'This mission has no tasks yet', body: 'Add a task to describe a unit of work, the files it owns, and which agent should do it.' };
  }

  if (mission.status === 'planning' || mission.status === 'awaiting-approval') {
    const conflictNote = openConflicts.length
      ? ` ${plural(openConflicts.length, 'conflict')} detected. Fix scopes or dependencies first, or they will be flagged during the run.`
      : '';
    return {
      kind: 'approve',
      title: 'Review the plan, then approve',
      body: `FORGE proposed ${plural(tasks.length, 'task')}. Check each task's file scope, agent and dependencies. Edit or add tasks as needed. Nothing runs until you approve.${conflictNote}`,
    };
  }

  if (pausedCount > 0) {
    return {
      kind: 'needs',
      title: `${plural(pausedCount, 'agent')} paused, waiting for you`,
      body: 'Approve or deny the request at the top of the screen. The agent continues as soon as you decide.',
    };
  }

  if (openConflicts.length) {
    return {
      kind: 'conflicts',
      title: `${plural(openConflicts.length, 'conflict')} need${openConflicts.length === 1 ? 's' : ''} a decision`,
      body: 'Two tasks are touching the same files. Serialize them so one waits for the other, reassign, or dismiss if the overlap is intended.',
    };
  }

  const inReview = tasks.filter((t) => t.status === 'review');
  const clean = inReview.filter((t) => !t.manualApprovalRequired && !t.verificationStale);
  const ready = clean[0] ?? inReview[0];
  if (ready) {
    const waiting = inReview.length - clean.length;
    if (!clean.length) {
      return {
        kind: 'merge',
        title: `${plural(waiting, 'task')} need${waiting === 1 ? 's' : ''} your review`,
        body: 'Some checks could not be completed automatically, or the files changed since. Read the evidence, then sign off or run the checks again.',
        taskId: ready.id,
      };
    }
    return {
      kind: 'merge',
      title: `${plural(clean.length, 'task')} verified and ready to merge`,
      body: `Independent checks passed. Read the diff and evidence, then merge.${waiting ? ` ${plural(waiting, 'more task')} need${waiting === 1 ? 's' : ''} your sign-off or a fresh check.` : ''}`,
      taskId: ready.id,
    };
  }

  const stuck = tasks.find((t) => t.status === 'failed' || t.status === 'blocked');
  if (stuck && c.running + c.verifying === 0) {
    return {
      kind: 'attention',
      title: `${plural(c.attention, 'task')} need${c.attention === 1 ? 's' : ''} attention`,
      body: stuck.error ?? 'An agent got stuck. Open the task to read the error, send guidance, or retry.',
      taskId: stuck.id,
    };
  }

  if (c.running + c.verifying + c.waiting > 0) {
    const parts = [
      c.running && `${c.running} running`,
      c.verifying && `${c.verifying} verifying`,
      c.waiting && `${c.waiting} queued`,
    ].filter(Boolean);
    return {
      kind: 'watch',
      title: 'Agents are working',
      body: `${parts.join(' · ')}. Each task runs in its own Git worktree; finished work is verified automatically before it reaches you.`,
    };
  }

  if (stuck) {
    return { kind: 'attention', title: `${plural(c.attention, 'task')} need attention`, body: stuck.error ?? 'Open the task to see what went wrong.', taskId: stuck.id };
  }

  return {
    kind: 'done',
    title: 'Mission complete',
    body: `${plural(c.merged, 'task')} merged into the base branch.`,
  };
}

/** Task IDs that (transitively) depend on `taskId` — choosing any of them as a dependency would create a cycle. */
export function dependents(taskId: string, tasks: Task[]): Set<string> {
  const out = new Set<string>();
  const stack = [taskId];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const t of tasks) {
      if (t.dependsOn.includes(cur) && !out.has(t.id)) {
        out.add(t.id);
        stack.push(t.id);
      }
    }
  }
  return out;
}

/** Normalize a relative path or glob pattern the same way as apps/host/src/fs/pathGuard.ts + gitService.ts. */
export function normalizeRelPath(p: string): string {
  const cleaned = p
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/\/+/g, '/')
    .replace(/\/+$/, '');
  return cleaned;
}

function globSegmentToRegExp(segment: string): RegExp {
  const escaped = segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp(`^${escaped}$`);
}

function isGlobSegment(seg: string): boolean {
  return seg.includes('*') || seg.includes('?');
}

/** Segment-aware glob match matching apps/host/src/git/gitService.ts (`*` in one segment, `**` spans segments). */
export function globMatches(filePath: string, pattern: string): boolean {
  const fileSegs = normalizeRelPath(filePath).split('/').filter(Boolean);
  const patSegs = normalizeRelPath(pattern).split('/').filter(Boolean);
  const memo = new Map<string, boolean>();
  const match = (fi: number, pi: number): boolean => {
    const key = `${fi}:${pi}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let res = false;
    if (pi === patSegs.length) {
      res = fi === fileSegs.length;
    } else {
      const seg = patSegs[pi]!;
      if (seg === '**') {
        res = match(fi, pi + 1) || (fi < fileSegs.length && match(fi + 1, pi));
      } else if (fi < fileSegs.length) {
        res = globSegmentToRegExp(seg).test(fileSegs[fi]!) && match(fi + 1, pi + 1);
      }
    }
    memo.set(key, res);
    return res;
  };
  return match(0, 0);
}

/**
 * Segment-aware overlap test for two ownedPaths entries (mirrors gitService.ts
 * and handles `*`, `**`, `?`, `.`, trailing slashes, and literal prefixes).
 */
export function pathsOverlap(a: string, b: string): boolean {
  const normA = normalizeRelPath(a);
  const normB = normalizeRelPath(b);
  if (!normA || !normB) return false;
  if (normA === '.' || normB === '.' || normA === '*' || normB === '*' || normA === '**' || normB === '**') return true;

  const hasGlobA = isGlobSegment(normA);
  const hasGlobB = isGlobSegment(normB);

  // If neither has glob wildcards, exact segment prefix check is exact.
  if (!hasGlobA && !hasGlobB) {
    return normA === normB || normA.startsWith(`${normB}/`) || normB.startsWith(`${normA}/`);
  }

  // If one is a literal path and the other is a glob, test direct glob match as well as prefix reachability.
  if (hasGlobA && !hasGlobB) {
    if (globMatches(normB, normA)) return true;
    const prefixA = literalPrefix(normA);
    if (!prefixA) return true;
    return normB === prefixA || normB.startsWith(`${prefixA}/`) || prefixA.startsWith(`${normB}/`);
  }
  if (!hasGlobA && hasGlobB) {
    if (globMatches(normA, normB)) return true;
    const prefixB = literalPrefix(normB);
    if (!prefixB) return true;
    return normA === prefixB || normA.startsWith(`${prefixB}/`) || prefixB.startsWith(`${normA}/`);
  }

  // Both contain globs — mirror gitService.ts conservative literalPrefix overlap,
  // plus handle disjoint literal prefixes under shared root and `**` reachability.
  const prefixA = literalPrefix(normA);
  const prefixB = literalPrefix(normB);
  if (!prefixA || !prefixB) return true;
  if (prefixA === '.' || prefixB === '.') return true;
  if (prefixA !== prefixB && !prefixA.startsWith(`${prefixB}/`) && !prefixB.startsWith(`${prefixA}/`)) {
    return false;
  }

  // Same prefix: refine when both are single-segment patterns without `**` (e.g. `src/*.ts` vs `src/*.md`).
  const segsA = normA.split('/');
  const segsB = normB.split('/');
  const minLen = Math.min(segsA.length, segsB.length);
  for (let i = 0; i < minLen; i++) {
    const sa = segsA[i]!;
    const sb = segsB[i]!;
    if (sa === '**' || sb === '**') return true;
    if (!isGlobSegment(sa) && !isGlobSegment(sb) && sa !== sb) return false;
    if (!isGlobSegment(sa) && isGlobSegment(sb) && !globSegmentToRegExp(sb).test(sa)) return false;
    if (isGlobSegment(sa) && !isGlobSegment(sb) && !globSegmentToRegExp(sa).test(sb)) return false;
    // Check disjoint literal extensions like `*.ts` vs `*.md`
    const extA = staticExtension(sa);
    const extB = staticExtension(sb);
    if (extA && extB && extA !== extB) return false;
  }
  return true;
}

function literalPrefix(normPath: string): string {
  const segs = normPath.split('/').filter(Boolean);
  const keep: string[] = [];
  for (const seg of segs) {
    if (isGlobSegment(seg)) break;
    keep.push(seg);
  }
  return keep.join('/');
}

function staticExtension(seg: string): string | null {
  const m = /^\*\.([a-zA-Z0-9_-]+)$/.exec(seg);
  return m ? m[1]!.toLowerCase() : null;
}
