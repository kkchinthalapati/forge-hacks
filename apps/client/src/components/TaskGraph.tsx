import React, { useMemo } from 'react';
import type { ConflictRecord, Task } from '@forge/protocol';
import { AlertTriangle, CheckCircle2, GitBranch, Lock } from 'lucide-react';
import { taskStatusMeta } from '../lib/status.ts';

interface TaskGraphProps {
  tasks: Task[];
  conflicts: ConflictRecord[];
  selectedTaskId: string | null;
  onSelectTask: (id: string) => void;
}

const NODE_W = 248;
const NODE_H = 112;
const COL_GAP = 86;
const ROW_GAP = 28;
const PAD = 32;

export const TaskGraph: React.FC<TaskGraphProps> = ({ tasks, conflicts, selectedTaskId, onSelectTask }) => {
  const layout = useMemo(() => {
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const depthCache = new Map<string, number>();

    const depthOf = (id: string, visiting = new Set<string>()): number => {
      if (depthCache.has(id)) return depthCache.get(id)!;
      if (visiting.has(id)) return 0;
      visiting.add(id);
      const t = byId.get(id);
      if (!t || !t.dependsOn.length) {
        depthCache.set(id, 0);
        return 0;
      }
      const d = 1 + Math.max(...t.dependsOn.filter((dep) => byId.has(dep)).map((dep) => depthOf(dep, visiting)));
      depthCache.set(id, d);
      return d;
    };

    const cols = new Map<number, Task[]>();
    for (const t of tasks) {
      const d = depthOf(t.id);
      const list = cols.get(d) ?? [];
      list.push(t);
      cols.set(d, list);
    }

    const pos = new Map<string, { x: number; y: number }>();
    let maxCol = 0;
    let maxRows = 1;
    for (const [col, list] of cols.entries()) {
      maxCol = Math.max(maxCol, col);
      maxRows = Math.max(maxRows, list.length);
      list.forEach((t, row) => {
        pos.set(t.id, {
          x: PAD + col * (NODE_W + COL_GAP),
          y: PAD + row * (NODE_H + ROW_GAP),
        });
      });
    }

    const edges: Array<{ from: string; to: string; satisfied: boolean }> = [];
    for (const t of tasks) {
      for (const depId of t.dependsOn) {
        const dep = byId.get(depId);
        if (dep && pos.has(depId) && pos.has(t.id)) {
          edges.push({ from: depId, to: t.id, satisfied: dep.status === 'review' || dep.status === 'done' });
        }
      }
    }

    const width = Math.max(760, PAD * 2 + (maxCol + 1) * NODE_W + maxCol * COL_GAP);
    const height = Math.max(360, PAD * 2 + maxRows * NODE_H + (maxRows - 1) * ROW_GAP);
    return { pos, edges, width, height };
  }, [tasks]);

  const conflictTaskIds = useMemo(() => {
    const set = new Set<string>();
    for (const c of conflicts) {
      if (c.status === 'open') for (const id of c.taskIds) set.add(id);
    }
    return set;
  }, [conflicts]);

  if (!tasks.length) {
    return (
      <div className="flex h-64 items-center justify-center rounded-md border border-dashed border-[#2D333F] text-sm text-[#6E7686]">
        No tasks in this mission yet. Create a mission to generate a dependency graph.
      </div>
    );
  }

  return (
    <div className="relative overflow-auto rounded-md border border-[#22262F] bg-[#0E1014]">
      <div className="relative" style={{ width: layout.width, height: layout.height }}>
        <svg className="pointer-events-none absolute inset-0" width={layout.width} height={layout.height}>
          <defs>
            <marker id="arrow-muted" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
              <path d="M0,1 L7,4 L0,7 Z" fill="#464E5F" />
            </marker>
            <marker id="arrow-ok" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
              <path d="M0,1 L7,4 L0,7 Z" fill="#3FB980" />
            </marker>
          </defs>
          {layout.edges.map((e) => {
            const p1 = layout.pos.get(e.from)!;
            const p2 = layout.pos.get(e.to)!;
            const x1 = p1.x + NODE_W;
            const y1 = p1.y + NODE_H / 2;
            const x2 = p2.x - 4;
            const y2 = p2.y + NODE_H / 2;
            const mx = (x1 + x2) / 2;
            return (
              <path
                key={`${e.from}-${e.to}`}
                d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`}
                fill="none"
                stroke={e.satisfied ? '#3FB980' : '#464E5F'}
                strokeWidth={1.75}
                markerEnd={e.satisfied ? 'url(#arrow-ok)' : 'url(#arrow-muted)'}
              />
            );
          })}
        </svg>

        {tasks.map((task) => {
          const p = layout.pos.get(task.id);
          if (!p) return null;
          const meta = taskStatusMeta(task.status);
          const hasConflict = conflictTaskIds.has(task.id);
          const selected = task.id === selectedTaskId;
          return (
            <button
              key={task.id}
              type="button"
              onClick={() => onSelectTask(task.id)}
              style={{ left: p.x, top: p.y, width: NODE_W, height: NODE_H }}
              className={`absolute flex flex-col justify-between rounded-md border p-3 text-left transition-colors ${
                selected
                  ? 'border-[#E5A445] bg-[#171A20]'
                  : hasConflict
                    ? 'border-[#E55C65]/70 bg-[#141216] hover:border-[#E55C65]'
                    : 'border-[#22262F] bg-[#111317] hover:border-[#394152]'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className={`h-2 w-2 shrink-0 rounded-full ${meta.dot}`} />
                  <span className="truncate text-[11px] font-medium uppercase tracking-wider text-[#A1A8B6]">
                    {meta.label}
                  </span>
                </div>
                {hasConflict ? (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[#E55C65]" />
                ) : task.status === 'review' || task.status === 'done' ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#3FB980]" />
                ) : null}
              </div>

              <div className="line-clamp-2 text-[13px] font-medium leading-snug text-[#ECEEF2]">
                {task.title}
              </div>

              <div className="flex items-center justify-between gap-2 text-[11px] text-[#6E7686]">
                <span className="flex items-center gap-1 truncate mono">
                  <Lock className="h-3 w-3 shrink-0" />
                  {task.ownedPaths[0] ?? 'unscoped'}
                </span>
                <span className="flex items-center gap-1 shrink-0 mono text-[#A1A8B6]">
                  <GitBranch className="h-3 w-3" />
                  {task.providerId}
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
};
