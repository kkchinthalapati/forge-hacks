import React, { useMemo, useState } from 'react';
import type { Mission, ProviderInfo, Task, TaskPriority } from '@forge/protocol';
import { AlertTriangle } from 'lucide-react';
import { api } from '../lib/api.ts';
import { isSimulatorProvider, providerReadinessMeta, taskStatusMeta } from '../lib/status.ts';
import { dependents, pathsOverlap } from '../lib/workflow.ts';
import { Button, Dot, Field, Modal, Segmented, SimulatorBadge, cx } from './ui.tsx';

interface TaskEditorProps {
  mission: Mission;
  /** Existing task to edit; omit to create a new task. */
  task?: Task | null;
  missionTasks: Task[];
  providers: ProviderInfo[];
  onClose: () => void;
  onSaved: (task: Task, created: boolean) => void;
  onError: (msg: string) => void;
}

const PRIORITIES: Array<{ value: TaskPriority; label: string }> = [
  { value: 'low', label: 'Low' },
  { value: 'normal', label: 'Normal' },
  { value: 'high', label: 'High' },
  { value: 'urgent', label: 'Urgent' },
];

const splitLines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

export const TaskEditor: React.FC<TaskEditorProps> = ({ mission, task, missionTasks, providers, onClose, onSaved, onError }) => {
  const isNew = !task;
  const defaultProvider =
    providers.find((p) => p.kind === 'cli' && p.installed)?.id ??
    providers.find((p) => p.kind === 'simulator')?.id ??
    providers.find((p) => p.installed)?.id ??
    providers[0]?.id ??
    '';

  const [title, setTitle] = useState(task?.title ?? '');
  const [description, setDescription] = useState(task?.description ?? '');
  const [providerId, setProviderId] = useState(task?.providerId ?? defaultProvider);
  const [priority, setPriority] = useState<TaskPriority>(task?.priority ?? 'normal');
  const [paths, setPaths] = useState((task?.ownedPaths ?? []).join('\n'));
  const [dependsOn, setDependsOn] = useState<string[]>(task?.dependsOn ?? []);
  const [criteria, setCriteria] = useState((task?.acceptanceCriteria ?? []).map((c) => c.text).join('\n'));
  const [busy, setBusy] = useState(false);

  const others = missionTasks.filter((t) => t.id !== task?.id);
  const cyclic = useMemo(() => (task ? dependents(task.id, missionTasks) : new Set<string>()), [task, missionTasks]);

  // Live hint: which other tasks claim overlapping files and aren't ordered relative to this one?
  const overlaps = useMemo(() => {
    const mine = splitLines(paths);
    if (!mine.length) return [];
    return others
      .filter((o) => !dependsOn.includes(o.id) && !o.dependsOn.includes(task?.id ?? '__new__'))
      .filter((o) => o.status !== 'done' && o.status !== 'cancelled')
      .map((o) => ({ task: o, paths: o.ownedPaths.filter((op) => mine.some((mp) => pathsOverlap(mp, op))) }))
      .filter((o) => o.paths.length);
  }, [paths, others, dependsOn, task?.id]);

  const toggleDep = (id: string) =>
    setDependsOn((cur) => (cur.includes(id) ? cur.filter((d) => d !== id) : [...cur, id]));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    try {
      const criteriaLines = splitLines(criteria);
      const ownedPaths = splitLines(paths);
      if (isNew) {
        const created = await api.addTask(mission.id, {
          title: title.trim(),
          description: description.trim() || undefined,
          providerId,
          priority,
          ownedPaths,
          dependsOn,
          acceptanceCriteria: criteriaLines.map((text) => ({ text })),
        });
        onSaved(created, true);
      } else {
        // Only send acceptance criteria when they changed: the host re-creates them, and we
        // don't want to drop per-criterion commands for an unrelated edit.
        const before = task.acceptanceCriteria.map((c) => c.text);
        const criteriaChanged = before.length !== criteriaLines.length || before.some((t, i) => t !== criteriaLines[i]);
        const byText = new Map(task.acceptanceCriteria.map((c) => [c.text, c]));
        const updated = await api.updateTask(task.id, {
          title: title.trim(),
          description: description.trim(),
          providerId,
          priority,
          ownedPaths,
          dependsOn,
          ...(criteriaChanged
            ? {
                acceptanceCriteria: criteriaLines.map((text) => ({
                  text,
                  command: byText.get(text)?.command ?? null,
                  expectFile: byText.get(text)?.expectFile ?? null,
                })),
              }
            : {}),
        });
        onSaved(updated, false);
      }
    } catch (err) {
      onError((err as Error).message);
      setBusy(false);
    }
  };

  const missionLive = mission.status === 'active';

  return (
    <Modal
      width="lg"
      title={isNew ? 'Add task' : 'Edit task'}
      description={
        isNew
          ? missionLive
            ? 'The mission is already running, so this task will be queued and start as soon as its dependencies allow.'
            : 'The task joins the plan and runs once you approve it.'
          : 'Changes apply to the plan. Nothing runs until you approve.'
      }
      onClose={onClose}
      onSubmit={submit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" busy={busy} disabled={!title.trim()}>
            {isNew ? 'Add task' : 'Save changes'}
          </Button>
        </>
      }
    >
      <Field label="Title">
        {(id) => (
          <input
            id={id}
            className="field"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. Add input validation to the signup handler"
            required
            autoFocus
          />
        )}
      </Field>

      <Field label="Instructions for the agent" hint="Included in the agent's brief. Be specific about the expected outcome.">
        {(id) => (
          <textarea
            id={id}
            className="field min-h-[76px] resize-y leading-relaxed"
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What should change, and how will we know it's right?"
          />
        )}
      </Field>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Agent">
          {(id) => (
            <div className="space-y-1.5">
              <select id={id} className="field" value={providerId} onChange={(e) => setProviderId(e.target.value)}>
                {providers.map((p) => {
                  const rm = providerReadinessMeta(p);
                  return (
                    <option key={p.id} value={p.id}>
                      {p.name} — {rm.label}
                    </option>
                  );
                })}
              </select>
              {isSimulatorProvider(providerId, providers) && (
                <div className="flex items-center gap-2 text-[11.5px] text-warn">
                  <SimulatorBadge />
                  <span>Offline demo output — not real AI execution.</span>
                </div>
              )}
            </div>
          )}
        </Field>
        <div>
          <span className="mb-1.5 block text-[12px] font-medium text-fg-muted">Priority</span>
          <Segmented label="Priority" value={priority} options={PRIORITIES} onChange={setPriority} />
        </div>
      </div>

      {!isNew && task?.latestVerificationId && (
        <div className="flex items-start gap-2 rounded-md border border-warn/30 bg-warn/[0.06] px-3 py-2 text-[12px] text-fg-muted">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warn" />
          <span>Editing scope, criteria, dependencies, or provider after verification marks existing evidence stale and clears manual sign-off.</span>
        </div>
      )}

      <Field
        label="Owned files"
        hint="One path or directory per line. The agent may only change these; anything else fails the scope check."
      >
        {(id) => (
          <textarea
            id={id}
            className="field mono min-h-[60px] resize-y text-[12px]"
            rows={2}
            value={paths}
            onChange={(e) => setPaths(e.target.value)}
            placeholder={'src/auth/\ntest/auth.test.js'}
            spellCheck={false}
          />
        )}
      </Field>

      {overlaps.length > 0 && (
        <div className="flex gap-2.5 rounded-md border border-warn/25 bg-warn/[0.06] px-3 py-2.5 text-[12px] leading-relaxed text-fg-muted">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warn" />
          <div>
            {overlaps.map((o) => (
              <p key={o.task.id}>
                Overlaps <span className="text-fg">{o.task.title}</span> on <span className="mono text-[11px]">{o.paths.join(', ')}</span>.
              </p>
            ))}
            <p className="mt-0.5 text-fg-subtle">Add it as a dependency so they run one after the other, or narrow the paths.</p>
          </div>
        </div>
      )}

      {others.length > 0 && (
        <div>
          <span className="mb-1.5 block text-[12px] font-medium text-fg-muted">Waits for</span>
          <div className="max-h-40 divide-y divide-line overflow-y-auto rounded-md border border-line-strong bg-canvas">
            {others.map((o) => {
              const wouldCycle = cyclic.has(o.id);
              const meta = taskStatusMeta(o.status);
              return (
                <label
                  key={o.id}
                  className={cx(
                    'flex items-center gap-2.5 px-3 py-2 text-[12.5px]',
                    wouldCycle ? 'cursor-not-allowed opacity-45' : 'cursor-pointer hover:bg-raised',
                  )}
                  title={wouldCycle ? 'That task already waits for this one.' : undefined}
                >
                  <input
                    type="checkbox"
                    className="accent-[#ededef]"
                    checked={dependsOn.includes(o.id)}
                    disabled={wouldCycle}
                    onChange={() => toggleDep(o.id)}
                  />
                  <Dot tone={meta.tone} />
                  <span className="min-w-0 flex-1 truncate text-fg">{o.title}</span>
                  <span className="shrink-0 mono text-[11px] text-fg-faint">{o.ownedPaths[0] ?? ''}</span>
                </label>
              );
            })}
          </div>
          <p className="mt-1.5 text-[11.5px] text-fg-faint">This task starts only after the selected tasks pass verification.</p>
        </div>
      )}

      <Field label="Acceptance criteria" hint="One per line. Checked by the independent verifier.">
        {(id) => (
          <textarea
            id={id}
            className="field min-h-[60px] resize-y leading-relaxed"
            rows={2}
            value={criteria}
            onChange={(e) => setCriteria(e.target.value)}
            placeholder="Returns 429 once the limit is reached"
          />
        )}
      </Field>
    </Modal>
  );
};
