import React, { useState } from 'react';
import type { ConflictRecord, ProviderInfo, Task } from '@forge/protocol';
import { ArrowLeftRight, ArrowRight, CheckCircle2, ChevronRight, RefreshCw, Repeat2 } from 'lucide-react';
import { api } from '../lib/api.ts';
import { conflictKindLabel, providerReadinessMeta, relativeTime, taskStatusMeta } from '../lib/status.ts';
import { Badge, Button, Dot, EmptyState, PageHeader, PathChip, cx } from './ui.tsx';

interface ConflictsPanelProps {
  projectId: string;
  conflicts: ConflictRecord[];
  tasks: Task[];
  providers: ProviderInfo[];
  isViewer?: boolean;
  onSelectTask: (id: string) => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}

const progressRank = (s: Task['status']) =>
  ({ done: 6, review: 5, verifying: 4, repair: 4, running: 3, queued: 2, blocked: 1, failed: 1 } as Partial<Record<Task['status'], number>>)[s] ?? 0;

const severityTone = { high: 'bad', medium: 'warn', low: 'neutral' } as const;

export const ConflictsPanel: React.FC<ConflictsPanelProps> = ({
  projectId,
  conflicts,
  tasks,
  providers,
  isViewer = false,
  onSelectTask,
  notify,
}) => {
  const [scanning, setScanning] = useState(false);
  const open = conflicts.filter((c) => c.status === 'open');
  const closed = conflicts.filter((c) => c.status !== 'open');

  const scan = async () => {
    setScanning(true);
    try {
      await api.scanConflicts(projectId);
      notify('ok', 'Scan complete.');
    } catch (e) {
      notify('err', (e as Error).message);
    } finally {
      setScanning(false);
    }
  };

  return (
    <div className="mx-auto flex max-w-[1000px] flex-col gap-5">
      <PageHeader
        title="Conflicts"
        description="FORGE watches for tasks that claim the same files, live diffs that collide across worktrees, and dependencies that can't be satisfied. Resolve them here before they turn into merge conflicts."
        actions={
          !isViewer && (
            <Button variant="secondary" icon={<RefreshCw className={cx('h-3.5 w-3.5', scanning && 'animate-spin')} />} onClick={scan} disabled={scanning}>
              Re-scan worktrees
            </Button>
          )
        }
      />

      {open.length === 0 ? (
        <EmptyState
          icon={<CheckCircle2 className="h-6 w-6 text-ok" />}
          title="No open conflicts"
          body="Every active task has its own files, and no live diffs overlap."
        />
      ) : (
        <ul className="flex flex-col gap-3">
          {open.map((c) => (
            <ConflictCard
              key={c.id}
              conflict={c}
              tasks={tasks}
              providers={providers}
              isViewer={isViewer}
              onSelectTask={onSelectTask}
              notify={notify}
            />
          ))}
        </ul>
      )}

      {closed.length > 0 && (
        <details className="group rounded-lg border border-line bg-surface">
          <summary className="flex items-center gap-2 px-4 py-2.5 text-[12.5px] text-fg-subtle hover:text-fg">
            <ChevronRight className="h-3.5 w-3.5 transition-transform group-open:rotate-90" />
            {closed.length} resolved or dismissed
          </summary>
          <ul className="divide-y divide-line border-t border-line">
            {closed.map((c) => (
              <li key={c.id} className="flex items-start gap-3 px-4 py-2.5 text-[12.5px]">
                <Badge tone="faint" className="mt-px">
                  {c.status}
                </Badge>
                <div className="min-w-0 flex-1">
                  <p className="text-fg-muted">{c.summary}</p>
                  {c.resolution && <p className="mt-0.5 text-[12px] text-fg-faint">{c.resolution}</p>}
                </div>
                <span className="shrink-0 text-[11px] text-fg-faint">{relativeTime(c.updatedAt)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
};

const ConflictCard: React.FC<{
  conflict: ConflictRecord;
  tasks: Task[];
  providers: ProviderInfo[];
  isViewer: boolean;
  onSelectTask: (id: string) => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}> = ({ conflict: c, tasks, providers, isViewer, onSelectTask, notify }) => {
  const [busy, setBusy] = useState<'serialize' | 'dismiss' | 'reassign' | null>(null);
  const [showReassign, setShowReassign] = useState(false);
  const involved = c.taskIds.map((id) => tasks.find((t) => t.id === id)).filter((t): t is Task => Boolean(t));
  const [swapped, setSwapped] = useState(() => {
    const [a, b] = involved;
    return Boolean(a && b && progressRank(b.status) > progressRank(a.status));
  });
  const [first, second] = swapped ? [involved[1], involved[0]] : [involved[0], involved[1]];

  const defaultProvider =
    providers.find((p) => p.kind === 'cli' && p.installed)?.id ??
    providers.find((p) => p.installed)?.id ??
    providers[0]?.id ??
    '';
  const [newProviderId, setNewProviderId] = useState(defaultProvider);
  const [reassignTaskId, setReassignTaskId] = useState(second?.id ?? first?.id ?? '');

  const resolve = async (action: 'serialize' | 'dismiss' | 'reassign') => {
    setBusy(action);
    try {
      if (action === 'serialize' && first && second) {
        await api.resolveConflict(c.id, { action: 'serialize', primaryTaskId: first.id, secondaryTaskId: second.id });
        notify('ok', `"${second.title}" now waits for "${first.title}".`);
      } else if (action === 'reassign' && newProviderId) {
        const targetTask = involved.find((t) => t.id === reassignTaskId) ?? second ?? first;
        await api.resolveConflict(c.id, {
          action: 'reassign',
          secondaryTaskId: targetTask?.id,
          newProviderId,
          note: `Reassigned ${targetTask?.title ?? 'task'} to ${newProviderId}`,
        });
        notify('ok', `Conflict resolved by reassigning to ${newProviderId}.`);
      } else {
        await api.resolveConflict(c.id, { action: 'dismiss', note: 'Acknowledged by human' });
        notify('ok', 'Conflict dismissed.');
      }
    } catch (e) {
      notify('err', (e as Error).message);
      setBusy(null);
    }
  };

  return (
    <li className="rounded-lg border border-line bg-surface">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
        <Dot tone={severityTone[c.severity]} />
        <span className="text-[12.5px] font-medium text-fg">{conflictKindLabel(c.kind)}</span>
        <Badge tone={severityTone[c.severity]}>{c.severity}</Badge>
        <span className="ml-auto text-[11px] text-fg-faint">detected {relativeTime(c.createdAt)}</span>
      </div>

      <div className="space-y-3 px-4 py-3.5">
        <p className="text-[13px] leading-relaxed text-fg">{c.summary}</p>

        {involved.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            {involved.map((t, i) => {
              const meta = taskStatusMeta(t.status);
              return (
                <React.Fragment key={t.id}>
                  {i > 0 && <span className="text-[11px] text-fg-faint">and</span>}
                  <button
                    type="button"
                    onClick={() => onSelectTask(t.id)}
                    className="flex max-w-[320px] items-center gap-2 rounded-md border border-line-strong bg-raised px-2.5 py-1 text-[12.5px] text-fg hover:border-line-hover"
                  >
                    <Dot tone={meta.tone} live={meta.live} />
                    <span className="truncate">{t.title}</span>
                  </button>
                </React.Fragment>
              );
            })}
          </div>
        )}

        {c.paths.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[11.5px] text-fg-faint">Files</span>
            {c.paths.map((p) => (
              <PathChip key={p} path={p} />
            ))}
          </div>
        )}

        {c.suggestion && <p className="text-[12.5px] leading-relaxed text-fg-subtle">{c.suggestion}</p>}

        {showReassign && !isViewer && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-line-strong bg-canvas p-3">
            {involved.length > 1 && (
              <select
                aria-label="Task to reassign"
                className="field h-8 w-auto min-w-[180px] py-1 text-[12px]"
                value={reassignTaskId}
                onChange={(e) => setReassignTaskId(e.target.value)}
              >
                {involved.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title}
                  </option>
                ))}
              </select>
            )}
            <select
              aria-label="New provider"
              className="field h-8 w-auto min-w-[180px] py-1 text-[12px]"
              value={newProviderId}
              onChange={(e) => setNewProviderId(e.target.value)}
            >
              {providers.map((p) => {
                const rm = providerReadinessMeta(p);
                return (
                  <option key={p.id} value={p.id}>
                    {p.name} — {rm.label}
                  </option>
                );
              })}
            </select>
            <Button
              size="sm"
              variant="primary"
              busy={busy === 'reassign'}
              disabled={busy !== null || !newProviderId}
              onClick={() => resolve('reassign')}
            >
              Confirm reassign
            </Button>
          </div>
        )}
      </div>

      {!isViewer && (
        <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-2.5">
          {first && second && (
            <Button size="sm" variant="primary" busy={busy === 'serialize'} disabled={busy !== null} onClick={() => resolve('serialize')}>
              Run in order
              <span className="flex max-w-[360px] items-center gap-1 truncate font-normal text-canvas/70">
                · {first.title} <ArrowRight className="h-3 w-3 shrink-0" /> {second.title}
              </span>
            </Button>
          )}
          {first && second && (
            <Button size="sm" variant="ghost" icon={<ArrowLeftRight className="h-3.5 w-3.5" />} disabled={busy !== null} onClick={() => setSwapped((v) => !v)}>
              Swap order
            </Button>
          )}
          {involved.length > 0 && providers.length > 0 && (
            <Button
              size="sm"
              variant="secondary"
              icon={<Repeat2 className="h-3.5 w-3.5" />}
              disabled={busy !== null}
              onClick={() => setShowReassign((v) => !v)}
            >
              Reassign
            </Button>
          )}
          <Button size="sm" variant="ghost" busy={busy === 'dismiss'} disabled={busy !== null} onClick={() => resolve('dismiss')}>
            Dismiss — overlap is fine
          </Button>
        </div>
      )}
    </li>
  );
};
