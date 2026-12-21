import React, { useState } from 'react';
import type { Mission, Project } from '@forge/protocol';
import { api } from '../lib/api.ts';
import { Button, Field, Modal, Segmented } from './ui.tsx';

const isWindows = typeof navigator !== 'undefined' && /win/i.test(navigator.platform);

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
            onChange={(e) => setPath(e.target.value)}
            placeholder={isWindows ? 'C:\\code\\my-repo' : '/Users/you/code/my-repo'}
            spellCheck={false}
            autoFocus
            required
          />
        )}
      </Field>
      <Field label="Display name" hint="Optional. Defaults to the folder name.">
        {(id) => <input id={id} className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder="my-repo" />}
      </Field>
    </Modal>
  );
};

const EXAMPLE = {
  title: 'Harden the rate-limit guard',
  objective: 'Enforce a strict count < limit boundary in the rate-limit guard, document the contract, and add regression tests for the edge cases.',
  criteria: 'count == limit is rejected\nContract is documented in docs/\nAll tests pass under independent verification',
};

export const MissionModal: React.FC<{
  project: Project;
  onClose: () => void;
  onCreated: (mission: Mission, taskCount: number) => void;
  onError: (msg: string) => void;
}> = ({ project, onClose, onCreated, onError }) => {
  const [title, setTitle] = useState('');
  const [objective, setObjective] = useState('');
  const [criteria, setCriteria] = useState('');
  const [maxConcurrent, setMaxConcurrent] = useState<'1' | '2' | '3' | '4'>('2');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !objective.trim()) return;
    setBusy(true);
    try {
      const res = await api.createMission({
        projectId: project.id,
        title: title.trim(),
        objective: objective.trim(),
        acceptanceCriteria: criteria
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
        maxConcurrent: Number(maxConcurrent),
        autoPropose: true,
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
            onClick={() => {
              setTitle(EXAMPLE.title);
              setObjective(EXAMPLE.objective);
              setCriteria(EXAMPLE.criteria);
            }}
          >
            Use demo example
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" busy={busy} disabled={!title.trim() || !objective.trim()}>
            Propose plan
          </Button>
        </>
      }
    >
      <Field label="Title">
        {(id) => (
          <input id={id} className="field" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Add bearer-token auth to the API" autoFocus required />
        )}
      </Field>
      <Field label="Objective" hint="What should be true when this mission is done? Mention the areas of the codebase involved.">
        {(id) => (
          <textarea
            id={id}
            className="field min-h-[84px] resize-y leading-relaxed"
            rows={3}
            value={objective}
            onChange={(e) => setObjective(e.target.value)}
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
            value={criteria}
            onChange={(e) => setCriteria(e.target.value)}
          />
        )}
      </Field>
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
