import type { ConflictRecord, Mission, Task } from '@forge/protocol';

export type NavView = 'mission' | 'graph' | 'conflicts' | 'review' | 'fleet' | 'context';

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
  | { kind: 'approve'; title: string; body: string }
  | { kind: 'conflicts'; title: string; body: string }
  | { kind: 'merge'; title: string; body: string; taskId: string }
  | { kind: 'attention'; title: string; body: string; taskId: string }
  | { kind: 'watch'; title: string; body: string }
  | { kind: 'done'; title: string; body: string }
  | { kind: 'empty'; title: string; body: string };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The single most useful thing the human can do next for this mission. */
export function nextAction(mission: Mission, tasks: Task[], openConflicts: ConflictRecord[]): NextAction {
  const c = pipelineCounts(tasks);

  if (!tasks.length) {
    return { kind: 'empty', title: 'This mission has no tasks yet', body: 'Add a task to describe a unit of work, the files it owns, and which agent should do it.' };
  }

  if (mission.status === 'planning' || mission.status === 'awaiting-approval') {
    const conflictNote = openConflicts.length
      ? ` ${plural(openConflicts.length, 'conflict')} detected — fix scopes or dependencies first, or they will be flagged during the run.`
      : '';
    return {
      kind: 'approve',
      title: 'Review the plan, then approve',
      body: `FORGE proposed ${plural(tasks.length, 'task')}. Check each task's file scope, agent and dependencies. Edit or add tasks as needed — nothing runs until you approve.${conflictNote}`,
    };
  }

  if (openConflicts.length) {
    return {
      kind: 'conflicts',
      title: `${plural(openConflicts.length, 'conflict')} need${openConflicts.length === 1 ? 's' : ''} a decision`,
      body: 'Two tasks are touching the same files. Serialize them so one waits for the other, or dismiss if the overlap is intended.',
    };
  }

  const ready = tasks.find((t) => t.status === 'review');
  if (ready) {
    return {
      kind: 'merge',
      title: `${plural(c.ready, 'task')} verified and ready to merge`,
      body: 'Independent checks passed. Read the diff and verification evidence, then merge. Nothing merges without you.',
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

function normPath(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/** True if two ownedPath prefixes could cover the same file. */
export function pathsOverlap(a: string, b: string): boolean {
  const x = normPath(a);
  const y = normPath(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}
