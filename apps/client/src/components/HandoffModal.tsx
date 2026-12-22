import React, { useMemo, useState } from 'react';
import type { AgentSession, ParticipantKind, RoomParticipant, Task } from '@forge/protocol';
import { ArrowRightLeft } from 'lucide-react';
import { api } from '../lib/api.ts';
import { taskStatusMeta } from '../lib/status.ts';
import { Button, Field, Modal, Segmented, cx } from './ui.tsx';

interface HandoffModalProps {
  projectId: string;
  task: Task | null;
  session?: AgentSession | null;
  participants: RoomParticipant[];
  sessions: AgentSession[];
  /** The current user, who can't hand work to themselves. */
  selfId: string | null;
  onClose: () => void;
  onCreated: () => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}

export const HandoffModal: React.FC<HandoffModalProps> = ({
  projectId,
  task,
  session,
  participants,
  sessions,
  selfId,
  onClose,
  onCreated,
  notify,
}) => {
  const humanTargets = useMemo(
    () => participants.filter((p) => p.kind === 'human' && p.id !== selfId).map((p) => p.displayName),
    [participants, selfId],
  );
  const agentTargets = useMemo(() => {
    const names = new Set<string>();
    for (const s of sessions) names.add(s.name);
    for (const p of participants) {
      if (p.kind === 'agent') names.add(p.displayName);
    }
    return Array.from(names);
  }, [sessions, participants]);

  const [toKind, setToKind] = useState<ParticipantKind>(humanTargets.length > 0 ? 'human' : 'agent');
  const [toName, setToName] = useState<string>(humanTargets[0] ?? agentTargets[0] ?? '');
  const [summary, setSummary] = useState(
    task
      ? `Handing off "${task.title}" (${taskStatusMeta(task.status).label.toLowerCase()}). Next: check the latest edits and finish the remaining acceptance criteria.`
      : '',
  );
  const [decisions, setDecisions] = useState('');
  const [busy, setBusy] = useState(false);

  const suggestions = toKind === 'human' ? humanTargets : agentTargets;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!toName.trim() || !summary.trim()) return;
    setBusy(true);
    try {
      await api.createHandoff({
        projectId,
        missionId: task?.missionId ?? session?.missionId ?? null,
        taskId: task?.id ?? session?.taskId ?? null,
        toName: toName.trim(),
        toKind,
        summary: summary.trim(),
        branchName: task?.branchName ?? session?.branchName ?? null,
        worktreePath: task?.worktreePath ?? session?.cwd ?? null,
        decisions: decisions
          .split('\n')
          .map((d) => d.trim())
          .filter(Boolean),
      });
      notify('ok', `Handed off to ${toName.trim()}.`);
      onCreated();
    } catch (err) {
      notify('err', (err as Error).message);
      setBusy(false);
    }
  };

  return (
    <Modal
      width="md"
      title="Hand off"
      description={
        task
          ? `Pass "${task.title}" to a teammate or another agent, with its branch and the decisions made so far.`
          : 'Pass this work to someone else in the room.'
      }
      onClose={onClose}
      onSubmit={submit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            icon={<ArrowRightLeft className="h-3.5 w-3.5" />}
            busy={busy}
            disabled={!toName.trim() || !summary.trim()}
          >
            Hand off
          </Button>
        </>
      }
    >
      <div>
        <span className="mb-1.5 block text-[12px] font-medium text-fg-muted">Transfer to</span>
        <Segmented
          label="Recipient kind"
          value={toKind}
          onChange={(next) => {
            setToKind(next);
            const list = next === 'human' ? humanTargets : agentTargets;
            if (!list.includes(toName)) setToName(list[0] ?? '');
          }}
          options={[
            { value: 'human', label: 'Human teammate' },
            { value: 'agent', label: 'AI agent' },
          ]}
        />
      </div>

      <Field label={toKind === 'human' ? 'Teammate name' : 'Agent name'}>
        {(id) => (
          <div className="space-y-2">
            <input
              id={id}
              className="field"
              value={toName}
              onChange={(e) => setToName(e.target.value)}
              placeholder={toKind === 'human' ? 'e.g. Priya' : 'e.g. claude-worker-2'}
              required
              autoFocus
            />
            {suggestions.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {suggestions.map((name) => (
                  <button
                    key={name}
                    type="button"
                    onClick={() => setToName(name)}
                    aria-pressed={toName === name}
                    className={cx(
                      'max-w-full truncate rounded-md border px-2 py-1 text-[11.5px] transition-colors hover:text-fg',
                      toName === name ? 'border-fg-subtle bg-hover text-fg' : 'border-line-strong bg-raised text-fg-muted',
                    )}
                  >
                    {name}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </Field>

      {(task?.branchName || session?.branchName) && (
        <div className="rounded-md border border-line bg-canvas px-3 py-2 text-[11.5px] text-fg-subtle">
          Branch context:{' '}
          <span className="mono text-fg-muted">{task?.branchName ?? session?.branchName}</span>
          {(task?.worktreePath || session?.cwd) && (
            <div className="mt-0.5 truncate mono text-[10.5px] text-fg-faint">
              {task?.worktreePath ?? session?.cwd}
            </div>
          )}
        </div>
      )}

      <Field label="Summary" hint="What is done, what is blocked and what should happen next.">
        {(id) => (
          <textarea
            id={id}
            className="field min-h-[84px] resize-y leading-relaxed"
            rows={3}
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
            required
          />
        )}
      </Field>

      <Field label="Key decisions" hint="Optional. One decision per line.">
        {(id) => (
          <textarea
            id={id}
            className="field min-h-[60px] resize-y leading-relaxed"
            rows={2}
            value={decisions}
            onChange={(e) => setDecisions(e.target.value)}
            placeholder={'Kept rate-limit guard strictly < limit\nDid not touch migrations/'}
          />
        )}
      </Field>
    </Modal>
  );
};
