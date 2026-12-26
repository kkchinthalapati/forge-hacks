import React, { useState } from 'react';
import type { Mission, Project } from '@forge/protocol';
import { api } from '../lib/api.ts';
import { Button, Field, Modal, Segmented } from './ui.tsx';

const isWindows = typeof navigator !== 'undefined' && /win/i.test(navigator.platform);

export const ProjectFields: React.FC<{
  path: string;
  name: string;
  onPath: (v: string) => void;
  onName: (v: string) => void;
}> = ({ path, name, onPath, onName }) => (
  <>
    <Field
      label="Absolute path"
      hint={
        <>
          Trying the demo? Run <span className="mono text-fg-subtle">npm run demo:sandbox</span> and paste the path it prints — it ends in{' '}
          <span className="mono text-fg-subtle">.demo-sandbox{isWindows ? '\\' : '/'}forge-demo-app</span>.
        </>
      }
    >
      {(id) => (
        <input
          id={id}
          className="field mono text-[12px]"
          value={path}
          onChange={(e) => onPath(e.target.value)}
          placeholder={isWindows ? 'C:\\code\\my-repo' : '/Users/you/code/my-repo'}
          spellCheck={false}
          autoFocus
          required
        />
      )}
    </Field>
    <Field label="Display name" hint="Optional. Defaults to the folder name.">
      {(id) => <input id={id} className="field" value={name} onChange={(e) => onName(e.target.value)} placeholder="my-repo" />}
    </Field>
  </>
);

export interface MissionDraft {
  title: string;
  objective: string;
  /** One acceptance criterion per line. */
  criteria: string;
  /** Run with the scripted Local Simulator instead of an installed agent CLI. */
  simulator: boolean;
}

export const EMPTY_MISSION: MissionDraft = { title: '', objective: '', criteria: '', simulator: false };

export const EXAMPLE_MISSION: MissionDraft = {
  title: 'Harden the rate-limit guard',
  objective: 'Enforce a strict count < limit boundary in the rate-limit guard, document the contract, and add regression tests for the edge cases.',
  criteria: 'count == limit is rejected\nContract is documented in docs/\nAll tests pass under independent verification',
  simulator: true,
};

export const splitCriteria = (criteria: string): string[] =>
  criteria
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

export const MissionFields: React.FC<{ value: MissionDraft; onChange: (next: MissionDraft) => void }> = ({ value, onChange }) => (
  <>
    <Field label="Title">
      {(id) => (
        <input id={id} className="field" value={value.title} onChange={(e) => onChange({ ...value, title: e.target.value })} placeholder="e.g. Add bearer-token auth to the API" autoFocus required />
      )}
    </Field>
    <Field label="Objective" hint="What should be true when this mission is done? Mention the areas of the codebase involved.">
      {(id) => (
        <textarea
          id={id}
          className="field min-h-[84px] resize-y leading-relaxed"
          rows={3}
          value={value.objective}
          onChange={(e) => onChange({ ...value, objective: e.target.value })}
          required
        />
      )}
    </Field>
    <Field label="Acceptance criteria" hint="One per line. The independent verifier checks each one before anything can merge.">
      {(id) => (
        <textarea
          id={id}
          className="field min-h-[68px] resize-y leading-relaxed"
          rows={3}
          value={value.criteria}
          onChange={(e) => onChange({ ...value, criteria: e.target.value })}
        />
      )}
    </Field>
    <label className="flex cursor-pointer items-start gap-2 text-[12px] text-fg-muted">
      <input
        type="checkbox"
        checked={value.simulator}
        onChange={(e) => onChange({ ...value, simulator: e.target.checked })}
        className="mt-0.5"
      />
      <span>
        Use the Local Simulator (Demo)
        <span className="block text-fg-subtle">Scripted changes, no AI model or API key. Leave this off to use an installed agent CLI.</span>
      </span>
    </label>
  </>
);

export const ProjectModal: React.FC<{
  onClose: () => void;
  onOpened: (project: Project) => void;
  onError: (msg: string) => void;
}> = ({ onClose, onOpened, onError }) => {
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!path.trim()) return;
    setBusy(true);
    try {
      const project = await api.addProject({ rootPath: path.trim(), name: name.trim() || undefined });
      onOpened(project);
    } catch (err) {
      onError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Open a local Git repository"
      description="FORGE never touches your working branch. Every task runs in its own worktree and only merges when you say so."
      onClose={onClose}
      onSubmit={submit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" busy={busy} disabled={!path.trim()}>
            Open project
          </Button>
        </>
      }
    >
      <ProjectFields path={path} name={name} onPath={setPath} onName={setName} />
    </Modal>
  );
};

export const MissionModal: React.FC<{
  project: Project;
  onClose: () => void;
  onCreated: (mission: Mission, taskCount: number) => void;
  onError: (msg: string) => void;
}> = ({ project, onClose, onCreated, onError }) => {
  const [draft, setDraft] = useState<MissionDraft>(EMPTY_MISSION);
  const [maxConcurrent, setMaxConcurrent] = useState<'1' | '2' | '3' | '4'>('2');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.title.trim() || !draft.objective.trim()) return;
    setBusy(true);
    try {
      const res = await api.createMission({
        projectId: project.id,
        title: draft.title.trim(),
        objective: draft.objective.trim(),
        acceptanceCriteria: splitCriteria(draft.criteria),
        maxConcurrent: Number(maxConcurrent),
        autoPropose: true,
        useSimulator: draft.simulator,
      });
      onCreated(res.mission, res.tasks.length);
    } catch (err) {
      onError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <Modal
      width="lg"
      title="New mission"
      description={
        <>
          Describe the goal for <span className="text-fg-muted">{project.name}</span>. FORGE proposes a task plan for you to review — nothing runs until you
          approve it.
        </>
      }
      onClose={onClose}
      onSubmit={submit}
      footer={
        <>
          <Button
            variant="ghost"
            className="mr-auto"
            onClick={() => setDraft(EXAMPLE_MISSION)}
          >
            Use demo example
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" busy={busy} disabled={!draft.title.trim() || !draft.objective.trim()}>
            Propose plan
          </Button>
        </>
      }
    >
      <MissionFields value={draft} onChange={setDraft} />
      <div>
        <span className="mb-1.5 block text-[12px] font-medium text-fg-muted">Agents in parallel</span>
        <Segmented
          label="Agents in parallel"
          value={maxConcurrent}
          onChange={setMaxConcurrent}
          options={[
            { value: '1', label: '1' },
            { value: '2', label: '2' },
            { value: '3', label: '3' },
            { value: '4', label: '4' },
          ]}
        />
      </div>
    </Modal>
  );
};
