import React, { useState } from 'react';
import type { ContextEntry } from '@forge/protocol';
import { BookOpen, Plus, Trash2 } from 'lucide-react';
import { api } from '../lib/api.ts';
import { relativeTime } from '../lib/status.ts';
import { Badge, Button, EmptyState, Field, IconButton, PageHeader, Segmented } from './ui.tsx';

interface ContextPanelProps {
  projectId: string;
  entries: ContextEntry[];
  isViewer?: boolean;
  notify: (kind: 'ok' | 'err', text: string) => void;
}

const KINDS: Array<{ value: ContextEntry['kind']; label: string }> = [
  { value: 'decision', label: 'Decision' },
  { value: 'convention', label: 'Convention' },
  { value: 'discovery', label: 'Discovery' },
  { value: 'task-note', label: 'Note' },
];

export const ContextPanel: React.FC<ContextPanelProps> = ({ projectId, entries, isViewer = false, notify }) => {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [kind, setKind] = useState<ContextEntry['kind']>('decision');
  const [includeInBrief, setIncludeInBrief] = useState(true);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !body.trim()) return;
    setBusy(true);
    try {
      await api.addContext({ projectId, kind, title: title.trim(), body: body.trim(), includeInBrief });
      setTitle('');
      setBody('');
      notify('ok', includeInBrief ? 'Saved. Future agent briefs will include it.' : 'Saved for reference.');
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto flex max-w-[1100px] flex-col gap-5">
      <PageHeader
        title="Project context"
        description="Shared memory for humans and agents: conventions, architecture decisions and discoveries. Entries marked for briefs are injected into every new agent's instructions."
      />
      <div className={isViewer ? 'grid gap-4' : 'grid gap-4 lg:grid-cols-[340px_minmax(0,1fr)]'}>
        {!isViewer && (
        <form onSubmit={submit} className="flex h-fit flex-col gap-4 rounded-lg border border-line bg-surface p-4">
          <div>
            <span className="mb-1.5 block text-[12px] font-medium text-fg-muted">Type</span>
            <Segmented label="Context type" value={kind} options={KINDS} onChange={setKind} />
          </div>
          <Field label="Title">
            {(id) => <input id={id} className="field" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. All handlers return typed errors" />}
          </Field>
          <Field label="Details" hint="Never store secrets or API keys here — this text is shared with agents.">
            {(id) => (
              <textarea
                id={id}
                className="field min-h-[110px] resize-y leading-relaxed"
                rows={5}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="What should every agent know?"
              />
            )}
          </Field>
          <label className="flex items-center gap-2 text-[12.5px] text-fg-muted">
            <input type="checkbox" className="accent-[#ededef]" checked={includeInBrief} onChange={(e) => setIncludeInBrief(e.target.checked)} />
            Include in agent briefs
          </label>
          <Button type="submit" variant="primary" icon={<Plus className="h-3.5 w-3.5" />} busy={busy} disabled={!title.trim() || !body.trim()}>
            Save context
          </Button>
        </form>
        )}

        <div className="flex flex-col gap-2.5">
          {entries.length ? (
            entries.map((entry) => (
              <article key={entry.id} className="group rounded-lg border border-line bg-surface px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone="neutral">{entry.kind}</Badge>
                      <h4 className="text-[13px] font-medium text-fg">{entry.title}</h4>
                    </div>
                    <p className="mt-1 text-[11.5px] text-fg-faint">
                      {entry.authorName} · {relativeTime(entry.createdAt)} · {entry.includeInBrief ? 'in agent briefs' : 'reference only'}
                    </p>
                  </div>
                  {!isViewer && (
                  <IconButton
                    label="Delete entry"
                    className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:text-bad"
                    onClick={() => {
                      if (window.confirm(`Delete "${entry.title}"?`)) {
                        api.deleteContext(entry.id).catch((e: Error) => notify('err', e.message));
                      }
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </IconButton>
                  )}
                </div>
                <p className="mt-2 whitespace-pre-wrap text-[12.5px] leading-relaxed text-fg-muted">{entry.body}</p>
              </article>
            ))
          ) : (
            <EmptyState
              icon={<BookOpen className="h-6 w-6" />}
              title="No context yet"
              body="Record decisions as you make them so the next agent doesn't have to rediscover them."
            />
          )}
        </div>
      </div>
    </div>
  );
};
