import React, { useState } from 'react';
import type { ContextEntry } from '@forge/protocol';
import { BookOpen, Plus, Trash2 } from 'lucide-react';
import { api } from '../lib/api.ts';
import { relativeTime } from '../lib/status.ts';

interface ContextPanelProps {
  projectId: string;
  entries: ContextEntry[];
  onNotify: (msg: string) => void;
  onError: (msg: string) => void;
}

export const ContextPanel: React.FC<ContextPanelProps> = ({ projectId, entries, onNotify, onError }) => {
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
      await api.addContext({ projectId, kind, title, body, includeInBrief });
      setTitle('');
      setBody('');
      onNotify('Context saved. Agents will receive it in future task briefs.');
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid h-full min-h-0 grid-cols-1 gap-4 lg:grid-cols-12">
      <form onSubmit={submit} className="flex flex-col gap-3 rounded-md border border-[#22262F] bg-[#111317] p-4 lg:col-span-4 h-fit">
        <div className="flex items-center gap-2">
          <BookOpen className="h-4 w-4 text-[#E5A445]" />
          <h3 className="text-sm font-semibold text-[#ECEEF2]">Add Project Context</h3>
        </div>
        <p className="text-xs text-[#6E7686]">
          Store conventions, architecture decisions, and discoveries. Never store secrets or API keys here.
        </p>
        <select
          value={kind}
          onChange={(e) => setKind(e.target.value as ContextEntry['kind'])}
          className="rounded border border-[#2D333F] bg-[#0B0C0E] px-2.5 py-2 text-xs text-[#ECEEF2]"
        >
          <option value="decision">Decision</option>
          <option value="convention">Convention</option>
          <option value="discovery">Discovery</option>
          <option value="task-note">Task Note</option>
        </select>
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Short title"
          className="rounded border border-[#2D333F] bg-[#0B0C0E] px-2.5 py-2 text-xs text-[#ECEEF2] focus:border-[#E5A445] focus:outline-none"
        />
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          rows={5}
          placeholder="Context details..."
          className="rounded border border-[#2D333F] bg-[#0B0C0E] px-2.5 py-2 text-xs text-[#ECEEF2] focus:border-[#E5A445] focus:outline-none"
        />
        <label className="flex items-center gap-2 text-xs text-[#A1A8B6]">
          <input
            type="checkbox"
            checked={includeInBrief}
            onChange={(e) => setIncludeInBrief(e.target.checked)}
            className="accent-[#E5A445]"
          />
          Inject into scoped agent briefs
        </label>
        <button
          type="submit"
          disabled={busy || !title.trim() || !body.trim()}
          className="flex items-center justify-center gap-1.5 rounded bg-[#E5A445] px-3 py-2 text-xs font-semibold text-[#111317] hover:bg-[#EFB359] disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" />
          Save Context
        </button>
      </form>

      <div className="flex min-h-0 flex-col gap-2.5 overflow-y-auto lg:col-span-8">
        {entries.length ? (
          entries.map((entry) => (
            <div key={entry.id} className="rounded-md border border-[#22262F] bg-[#111317] p-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="rounded border border-[#2D333F] bg-[#171A20] px-1.5 py-0.5 mono text-[10px] uppercase text-[#E5A445]">
                      {entry.kind}
                    </span>
                    <h4 className="text-sm font-medium text-[#ECEEF2]">{entry.title}</h4>
                  </div>
                  <p className="mt-1 text-[11px] text-[#6E7686]">
                    by {entry.authorName} · {relativeTime(entry.createdAt)} · {entry.includeInBrief ? 'Included in briefs' : 'Human reference only'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => api.deleteContext(entry.id).catch((e) => onError(e.message))}
                  className="rounded p-1 text-[#6E7686] hover:bg-[#1E222A] hover:text-[#E55C65]"
                  aria-label="Delete context"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
              <p className="mt-2.5 whitespace-pre-wrap text-xs leading-relaxed text-[#C4CAD6]">{entry.body}</p>
            </div>
          ))
        ) : (
          <div className="flex h-48 items-center justify-center rounded-md border border-dashed border-[#2D333F] text-sm text-[#6E7686]">
            No persistent project context recorded yet.
          </div>
        )}
      </div>
    </div>
  );
};
