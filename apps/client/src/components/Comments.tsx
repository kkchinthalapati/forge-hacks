import React, { useState } from 'react';
import type { AnchoredComment } from '@forge/protocol';
import { Check, Send } from 'lucide-react';
import { relativeTime } from '../lib/status.ts';
import { Badge, Button, IconButton, cx } from './ui.tsx';

/** One comment pinned to a diff line or hook event. */
export const CommentCard: React.FC<{
  comment: AnchoredComment;
  /** e.g. "line 12" */
  anchor?: string;
  onToggleResolved?: () => void;
}> = ({ comment: c, anchor, onToggleResolved }) => (
  <div
    className={cx(
      'flex items-start justify-between gap-2 rounded-md border px-3 py-2 text-[12px]',
      c.resolved ? 'border-line bg-surface' : 'border-line-strong bg-raised',
    )}
  >
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <span className="font-medium text-fg">{c.authorName}</span>
        {anchor && <span className="mono text-fg-subtle">{anchor}</span>}
        <span className="text-fg-subtle">{relativeTime(c.createdAt)}</span>
        {c.resolved && <Badge tone="ok">Resolved</Badge>}
      </div>
      <p className={cx('mt-0.5 whitespace-pre-wrap break-words leading-relaxed', c.resolved ? 'text-fg-subtle' : 'text-fg-muted')}>{c.body}</p>
    </div>
    {onToggleResolved && (
      <IconButton
        label={c.resolved ? 'Reopen thread' : 'Resolve thread'}
        className={cx('-mr-1 h-6 w-6', c.resolved ? 'text-ok' : 'hover:text-ok')}
        onClick={onToggleResolved}
      >
        <Check className="h-3.5 w-3.5" />
      </IconButton>
    )}
  </div>
);

/** Esc cancels, Ctrl/Cmd+Enter posts. `onPost` rejects to keep the draft open. */
export const CommentComposer: React.FC<{
  label: string;
  onPost: (body: string, sendToAgent: boolean) => Promise<void>;
  onCancel: () => void;
}> = ({ label, onPost, onCancel }) => {
  const [draft, setDraft] = useState('');
  const [sendToAgent, setSendToAgent] = useState(true);
  const [posting, setPosting] = useState(false);

  const submit = async (e: React.SyntheticEvent) => {
    e.preventDefault();
    if (!draft.trim() || posting) return;
    setPosting(true);
    try {
      await onPost(draft.trim(), sendToAgent);
    } catch {
      setPosting(false);
    }
  };

  return (
    <form
      onSubmit={submit}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          onCancel();
        } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          void submit(e);
        }
      }}
      className="space-y-2 rounded-md border border-line-strong bg-raised p-2.5"
    >
      <textarea
        rows={2}
        aria-label={label}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder={`${label}…`}
        className="field min-h-[52px] resize-y text-[12px]"
        autoFocus
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex cursor-pointer items-center gap-1.5 text-[12px] text-fg-muted">
          <input type="checkbox" checked={sendToAgent} onChange={(e) => setSendToAgent(e.target.checked)} className="accent-[#f0f0f3]" />
          Send to agent
        </label>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" type="submit" icon={<Send className="h-3 w-3" />} busy={posting} disabled={!draft.trim()}>
            Post
          </Button>
        </div>
      </div>
    </form>
  );
};
