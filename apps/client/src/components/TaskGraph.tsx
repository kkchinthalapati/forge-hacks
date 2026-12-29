import React, { useMemo } from 'react';
import type { ConflictRecord, ProviderInfo, Task } from '@forge/protocol';
import { AlertTriangle, Network } from 'lucide-react';
import { isSimulatorProvider, taskStatusMeta, toneClass } from '../lib/status.ts';
import { Dot, EmptyState, SimulatorBadge, cx } from './ui.tsx';

interface TaskGraphProps {
  tasks: Task[];
  conflicts: ConflictRecord[];
  providers: ProviderInfo[];
  selectedTaskId: string | null;
  onSelectTask: (id: string) => void;
}

const NODE_W = 236;
const NODE_H = 96;
const COL_GAP = 72;
const ROW_GAP = 20;
const PAD = 24;

const EDGE = { idle: 'var(--color-line-hover)', done: 'var(--color-ok)', focus: 'var(--color-brand-light)' };

export const TaskGraph: React.FC<TaskGraphProps> = ({ tasks, conflicts, providers, selectedTaskId, onSelectTask }) => {
  const layout = useMemo(() => {
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const depthCache = new Map<string, number>();

    const depthOf = (id: string, visiting = new Set<string>()): number => {
      const cached = depthCache.get(id);
      if (cached !== undefined) return cached;
      if (visiting.has(id)) return 0;
      visiting.add(id);
      const deps = byId.get(id)?.dependsOn.filter((d) => byId.has(d)) ?? [];
      const d = deps.length ? 1 + Math.max(...deps.map((dep) => depthOf(dep, visiting))) : 0;
      depthCache.set(id, d);
      return d;
    };

    const cols = new Map<number, Task[]>();
    for (const t of tasks) {
      const d = depthOf(t.id);
      cols.set(d, [...(cols.get(d) ?? []), t]);
    }

    let maxCol = 0;
    let maxRows = 1;
    for (const [col, list] of cols) {
      maxCol = Math.max(maxCol, col);
      maxRows = Math.max(maxRows, list.length);
    }
    const totalH = maxRows * NODE_H + (maxRows - 1) * ROW_GAP;

    const pos = new Map<string, { x: number; y: number }>();
    for (const [col, list] of cols) {
      // Vertically centre shorter columns so edges read left-to-right cleanly.
      const colH = list.length * NODE_H + (list.length - 1) * ROW_GAP;
      const offset = (totalH - colH) / 2;
      list.forEach((t, row) => {
        pos.set(t.id, { x: PAD + col * (NODE_W + COL_GAP), y: PAD + offset + row * (NODE_H + ROW_GAP) });
      });
    }

    const edges: Array<{ from: string; to: string; satisfied: boolean }> = [];
    for (const t of tasks) {
      for (const depId of t.dependsOn) {
        const dep = byId.get(depId);
        if (dep && pos.has(depId) && pos.has(t.id)) {
          edges.push({ from: depId, to: t.id, satisfied: dep.status === 'done' });
        }
      }
    }

    return {
      pos,
      edges,
      width: PAD * 2 + (maxCol + 1) * NODE_W + maxCol * COL_GAP,
      height: PAD * 2 + totalH,
      columns: maxCol + 1,
    };
  }, [tasks]);

  const conflictTaskIds = useMemo(
    () => new Set(conflicts.filter((c) => c.status === 'open').flatMap((c) => c.taskIds)),
    [conflicts],
  );

  const related = useMemo(() => {
    if (!selectedTaskId) return null;
    const set = new Set<string>([selectedTaskId]);
    for (const e of layout.edges) {
      if (e.from === selectedTaskId) set.add(e.to);
      if (e.to === selectedTaskId) set.add(e.from);
    }
    // Only focus the neighbourhood when there is one; an isolated node shouldn't grey out the graph.
    return set.size > 1 ? set : null;
  }, [selectedTaskId, layout.edges]);

  if (!tasks.length) {
    return (
      <EmptyState
        icon={<Network className="h-6 w-6" />}
        title="No tasks to graph yet"
        body="Create a mission or add tasks — dependencies between them will show up here."
      />
    );
  }

  const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? id;

  return (
    <div className="flex flex-col gap-2">
      <div className="overflow-auto rounded-lg border border-line bg-[radial-gradient(circle,var(--color-line)_1px,transparent_1px)] bg-[length:16px_16px]">
        <div className="relative" style={{ width: layout.width, height: layout.height, minWidth: '100%' }}>
          {/* Column labels */}
          {Array.from({ length: layout.columns }, (_, i) => (
            <span
              key={i}
              className="absolute top-1.5 text-[10.5px] font-medium text-fg-faint"
              style={{ left: PAD + i * (NODE_W + COL_GAP) }}
            >
              {i === 0 ? 'Starts immediately' : `Wave ${i + 1}`}
            </span>
          ))}

          <svg className="pointer-events-none absolute inset-0" width={layout.width} height={layout.height} aria-hidden="true">
            <defs>
              {Object.entries(EDGE).map(([k, c]) => (
                <marker key={k} id={`arrow-${k}`} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                  <path d="M0,1 L7,4 L0,7 Z" fill={c} />
                </marker>
              ))}
            </defs>
            {layout.edges.map((e) => {
              const p1 = layout.pos.get(e.from)!;
              const p2 = layout.pos.get(e.to)!;
              const x1 = p1.x + NODE_W;
              const y1 = p1.y + NODE_H / 2;
              const x2 = p2.x - 3;
              const y2 = p2.y + NODE_H / 2;
              const mx = (x1 + x2) / 2;
              const focused = related ? related.has(e.from) && related.has(e.to) && (e.from === selectedTaskId || e.to === selectedTaskId) : false;
              const key = focused ? 'focus' : e.satisfied ? 'done' : 'idle';
              return (
                <path
                  key={`${e.from}-${e.to}`}
                  d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`}
                  fill="none"
                  stroke={EDGE[key]}
                  strokeWidth={focused ? 1.75 : 1.25}
                  strokeDasharray={e.satisfied || focused ? undefined : '4 4'}
                  markerEnd={`url(#arrow-${key})`}
                  opacity={related && !focused ? 0.35 : 1}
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
            const dim = related !== null && !related.has(task.id);
            return (
              <button
                key={task.id}
                type="button"
                onClick={() => onSelectTask(task.id)}
                aria-pressed={selected}
                style={{ left: p.x, top: p.y, width: NODE_W, height: NODE_H }}
                className={cx(
                  'absolute flex flex-col justify-between rounded-lg border bg-surface px-3 py-2.5 text-left transition-[border-color,opacity] duration-150',
                  selected
                    ? 'border-brand-light bg-raised'
                    : hasConflict
                      ? 'border-warn/50 hover:border-warn'
                      : 'border-line-strong hover:border-line-hover',
                  dim && 'opacity-55',
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className={cx('flex items-center gap-1.5 text-[11px] font-medium', toneClass[meta.tone].text)}>
                    <Dot tone={meta.tone} live={meta.live} />
                    {meta.label}
                  </span>
                  <span className="flex items-center gap-1">
                    {isSimulatorProvider(task.providerId, providers) && <SimulatorBadge className="h-4 px-1 text-[9px]" label="SIM" />}
                    {hasConflict && (
                      <span title="Open conflict">
                        <AlertTriangle className="h-3.5 w-3.5 text-warn" />
                      </span>
                    )}
                  </span>
                </div>
                <div className="line-clamp-2 text-[12.5px] font-medium leading-snug text-fg">{task.title}</div>
                <div className="flex items-center justify-between gap-2 text-[11px] text-fg-faint">
                  <span className="truncate mono" title={task.ownedPaths.join(', ')}>
                    {task.ownedPaths[0] ?? 'no scope'}
                    {task.ownedPaths.length > 1 && ` +${task.ownedPaths.length - 1}`}
                  </span>
                  <span className="shrink-0 truncate">{providerName(task.providerId)}</span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-fg-faint">
        <span className="flex items-center gap-1.5">
          <svg width="22" height="6" aria-hidden="true">
            <line x1="0" y1="3" x2="22" y2="3" stroke={EDGE.idle} strokeWidth="1.5" strokeDasharray="4 4" />
          </svg>
          waiting on dependency
        </span>
        <span className="flex items-center gap-1.5">
          <svg width="22" height="6" aria-hidden="true">
            <line x1="0" y1="3" x2="22" y2="3" stroke={EDGE.done} strokeWidth="1.5" />
          </svg>
          dependency satisfied (parent merged)
        </span>
        <span className="flex items-center gap-1.5">
          <AlertTriangle className="h-3 w-3 text-warn" /> open conflict
        </span>
      </div>
    </div>
  );
};
