import React, { useMemo, useState } from 'react';
import type {
  AnchoredComment,
  HandoffRecord,
  HookDecision,
  HookEvent,
  HookEventType,
  HookPolicy,
  Task,
} from '@forge/protocol';
import {
  AlertTriangle,
  ArrowRightLeft,
  Check,
  ChevronRight,
  MessageSquarePlus,
  Send,
  Shield,
  SlidersHorizontal,
  Terminal,
  Zap,
} from 'lucide-react';
import { api, type AuditVerifyResponse } from '../lib/api.ts';
import {
  DEFAULT_HOOK_RECIPES,
  duration,
  hookDecisionMeta,
  hookEventTone,
  relativeTime,
} from '../lib/status.ts';
import { HooksReplay } from './HooksReplay.tsx';
import { Badge, Button, Dot, EmptyState, PageHeader, PathChip, Segmented, Switch, cx } from './ui.tsx';

interface HooksPanelProps {
  projectId: string;
  events: HookEvent[];
  policies: HookPolicy[];
  handoffs: HandoffRecord[];
  comments: AnchoredComment[];
  tasks: Task[];
  isViewer: boolean;
  auditState: AuditVerifyResponse | null;
  verifyingAudit: boolean;
  probingGate: boolean;
  onVerifyAudit: () => void;
  onTestApprovalGate: () => Promise<void> | void;
  onSelectTask: (id: string) => void;
  onCommentAdded: (comment: AnchoredComment) => void;
  onCommentUpdated: (comment: AnchoredComment) => void;
  onPolicyUpdated: (policy: HookPolicy) => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}

type FilterKey = 'All' | HookEventType;
type HooksViewMode = 'live' | 'replay';
const FILTERS: FilterKey[] = ['All', 'PreToolUse', 'PostToolUse', 'Approval', 'Overlap', 'Verification', 'Stop', 'Handoff'];

type TimelineItem =
  | { kind: 'hook'; id: string; createdAt: number; event: HookEvent }
  | { kind: 'handoff'; id: string; createdAt: number; handoff: HandoffRecord };

export const HooksPanel: React.FC<HooksPanelProps> = ({
  projectId,
  events,
  policies,
  handoffs,
  comments,
  tasks,
  isViewer,
  auditState,
  verifyingAudit,
  probingGate,
  onVerifyAudit,
  onTestApprovalGate,
  onSelectTask,
  onCommentAdded,
  onCommentUpdated,
  onPolicyUpdated,
  notify,
}) => {
  const [filter, setFilter] = useState<FilterKey>('All');
  const [mode, setMode] = useState<HooksViewMode>('live');
  const [showRecipes, setShowRecipes] = useState(true);
  const [busyRule, setBusyRule] = useState<string | null>(null);
  const [commentTargetId, setCommentTargetId] = useState<string | null>(null);

  const taskById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const commentsByEvent = useMemo(() => {
    const map = new Map<string, AnchoredComment[]>();
    for (const c of comments) {
      if (c.targetType !== 'hook-event') continue;
      const list = map.get(c.targetId) ?? [];
      list.push(c);
      map.set(c.targetId, list);
    }
    return map;
  }, [comments]);

  // Merge live policies from host with the 5 canonical built-in recipe definitions.
  const mergedPolicies = useMemo(() => {
    const byKey = new Map(policies.map((p) => [p.ruleKey, p]));
    const rows = DEFAULT_HOOK_RECIPES.map((def) => {
      const live = byKey.get(def.ruleKey);
      return {
        ruleKey: def.ruleKey,
        name: live?.name ?? def.name,
        description: live?.description ?? def.description,
        eventType: live?.eventType ?? def.eventType,
        enabled: live?.enabled ?? false,
        action: live?.action ?? def.defaultAction,
        synced: Boolean(live),
      };
    });
    // Include any custom host-defined rules not in DEFAULT_HOOK_RECIPES
    for (const p of policies) {
      if (!DEFAULT_HOOK_RECIPES.some((d) => d.ruleKey === p.ruleKey)) {
        rows.push({
          ruleKey: p.ruleKey,
          name: p.name,
          description: p.description,
          eventType: p.eventType,
          enabled: p.enabled,
          action: p.action,
          synced: true,
        });
      }
    }
    return rows;
  }, [policies]);

  const timeline = useMemo<TimelineItem[]>(() => {
    const items: TimelineItem[] = [];
    for (const event of events) {
      if (filter === 'All' || event.eventType === filter) {
        items.push({ kind: 'hook', id: `hook:${event.id}`, createdAt: event.createdAt, event });
      }
    }
    if (filter === 'All' || filter === 'Handoff') {
      for (const handoff of handoffs) {
        items.push({ kind: 'handoff', id: `handoff:${handoff.id}`, createdAt: handoff.createdAt, handoff });
      }
    }
    return items.sort((a, b) => b.createdAt - a.createdAt);
  }, [events, handoffs, filter]);

  const counts = useMemo(() => {
    const map: Partial<Record<FilterKey, number>> = { All: events.length + handoffs.length, Handoff: handoffs.length };
    for (const e of events) {
      map[e.eventType] = (map[e.eventType] ?? 0) + 1;
    }
    return map;
  }, [events, handoffs]);

  const shellGatePolicy = mergedPolicies.find((p) => p.ruleKey === 'approve-shell-commands');
  const shellGateOff = !shellGatePolicy?.enabled;
  const shellGateNonAsk = Boolean(shellGatePolicy?.enabled && shellGatePolicy.action !== 'ask');

  const updatePolicy = async (ruleKey: string, patch: { enabled?: boolean; action?: HookDecision }) => {
    setBusyRule(ruleKey);
    try {
      const updated = await api.updateHookPolicy(ruleKey, { ...patch, projectId });
      onPolicyUpdated(updated);
      notify('ok', `Updated guardrail "${updated.name}".`);
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setBusyRule(null);
    }
  };

  return (
    <div className="mx-auto flex max-w-[1200px] flex-col gap-4">
      <PageHeader
        title="Live hooks & guardrails"
        description="Real-time stream of PreToolUse, PostToolUse, Approval, Overlap, Verification, Stop, and Handoff events — plus live policy toggles enforced on every agent action."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Segmented<HooksViewMode>
              label="Hooks view mode"
              value={mode}
              onChange={setMode}
              options={[
                { value: 'live', label: 'Live' },
                { value: 'replay', label: 'Replay' },
              ]}
            />
            <Button
              size="sm"
              variant="needs"
              icon={<Zap className="h-3.5 w-3.5" />}
              busy={probingGate}
              disabled={isViewer}
              title={
                isViewer
                  ? 'Read-only viewer cannot trigger hook probes'
                  : shellGateOff
                    ? 'approve-shell-commands is OFF — enable it below so this probe triggers Needs You'
                    : 'Fire a live PreToolUse Bash probe to light up Needs You across connected screens'
              }
              onClick={() => void onTestApprovalGate()}
            >
              Test approval gate
            </Button>
            <button
              type="button"
              onClick={onVerifyAudit}
              disabled={verifyingAudit}
              title={auditState ? `Head SHA-256: ${auditState.headHash}` : 'Verify tamper-evident SHA-256 hook audit chain'}
              className={cx(
                'inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 mono text-[11.5px] font-medium transition-colors disabled:opacity-60',
                auditState?.valid === false
                  ? 'border-bad/40 bg-bad/10 text-bad hover:bg-bad/15'
                  : auditState?.valid
                    ? 'border-ok/35 bg-ok/10 text-ok hover:bg-ok/15'
                    : 'border-line bg-surface text-fg-subtle hover:bg-raised hover:text-fg',
              )}
            >
              <Shield className="h-3.5 w-3.5" />
              {verifyingAudit
                ? 'Verifying…'
                : auditState
                  ? `${auditState.valid ? '✓' : '✕'} ${auditState.total} · ${auditState.algorithm} ${auditState.headHash.slice(0, 8)}`
                  : 'Verify audit chain'}
            </button>
            <Button
              size="sm"
              variant={showRecipes ? 'secondary' : 'ghost'}
              icon={<SlidersHorizontal className="h-3.5 w-3.5" />}
              onClick={() => setShowRecipes((v) => !v)}
            >
              {showRecipes ? 'Hide recipes' : 'Hook recipes'}
            </Button>
          </div>
        }
      />

      {/* Crisp notice when shell approval recipe is off or not set to 'ask' */}
      {(shellGateOff || shellGateNonAsk) && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-warn/30 bg-warn/[0.06] px-3.5 py-2 text-[12px] text-fg-muted"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-warn" aria-hidden="true" />
            <span className="leading-relaxed">
              {shellGateOff ? (
                <>
                  <strong className="font-medium text-fg">Require approval for shell commands</strong> is turned OFF, so{' '}
                  <span className="mono text-fg-subtle">Test approval gate</span> will log <span className="mono text-ok">allow</span> instead of pausing in Needs You.
                </>
              ) : (
                <>
                  <strong className="font-medium text-fg">Require approval for shell commands</strong> is set to{' '}
                  <span className="mono text-fg">action: {shellGatePolicy?.action}</span>. Switch it to{' '}
                  <span className="mono text-needs">ask</span> to trigger the Needs You approval banner.
                </>
              )}
            </span>
          </div>
          {!isViewer && (
            <Button
              size="sm"
              variant="secondary"
              busy={busyRule === 'approve-shell-commands'}
              onClick={() => updatePolicy('approve-shell-commands', { enabled: true, action: 'ask' })}
            >
              Enable ask gate
            </Button>
          )}
        </div>
      )}

      {/* Filter pills (Live mode only) */}
      {mode === 'live' && (
        <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Filter hook events">
          {FILTERS.map((key) => {
            const active = filter === key;
            const count = counts[key] ?? 0;
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(key)}
                className={cx(
                  'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] transition-colors',
                  active
                    ? 'border-line-strong bg-hover text-fg'
                    : 'border-line bg-surface text-fg-subtle hover:bg-raised hover:text-fg-muted',
                )}
              >
                {key}
                {count > 0 && <span className="mono text-[10.5px] text-fg-faint tabular-nums">{count}</span>}
              </button>
            );
          })}
        </div>
      )}

      <div className={cx('grid gap-4', showRecipes ? 'lg:grid-cols-[minmax(0,1fr)_320px]' : 'grid-cols-1')}>
        {/* Event Stream OR SHA-256 Flight Recorder Replay */}
        {mode === 'replay' ? (
          <div className="min-w-0">
            <HooksReplay
              events={events}
              handoffs={handoffs}
              tasks={tasks}
              auditState={auditState}
              verifyingAudit={verifyingAudit}
              onVerifyAudit={onVerifyAudit}
              onSelectTask={onSelectTask}
              notify={notify}
            />
          </div>
        ) : (
          <section className="flex min-w-0 flex-col rounded-lg border border-line bg-surface">
            <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
              <h3 className="flex items-center gap-2 text-[12px] font-medium text-fg-muted">
                <Shield className="h-3.5 w-3.5 text-fg-faint" />
                Event timeline
                <span className="mono text-fg-faint">{timeline.length}</span>
              </h3>
              <span className="text-[11px] text-fg-faint">Click any event to inspect JSON or comment</span>
            </header>

            {timeline.length === 0 ? (
              <div className="p-6">
                <EmptyState
                  icon={<Shield className="h-6 w-6" />}
                  title="No hook events yet"
                  body="As agents execute tools, trigger approvals, or hand off work, every decision streams here live."
                />
              </div>
            ) : (
              <ul className="divide-y divide-line">
                {timeline.map((item) =>
                  item.kind === 'handoff' ? (
                    <HandoffTimelineRow
                      key={item.id}
                      handoff={item.handoff}
                      task={item.handoff.taskId ? taskById.get(item.handoff.taskId) : undefined}
                      onSelectTask={onSelectTask}
                    />
                  ) : (
                    <HookEventRow
                      key={item.id}
                      projectId={projectId}
                      event={item.event}
                      task={item.event.taskId ? taskById.get(item.event.taskId) : undefined}
                      comments={commentsByEvent.get(item.event.id) ?? []}
                      isViewer={isViewer}
                      composerOpen={commentTargetId === item.event.id}
                      onToggleComposer={() => setCommentTargetId((cur) => (cur === item.event.id ? null : item.event.id))}
                      onSelectTask={onSelectTask}
                      onCommentAdded={onCommentAdded}
                      onCommentUpdated={onCommentUpdated}
                      notify={notify}
                    />
                  ),
                )}
              </ul>
            )}
          </section>
        )}

        {/* Recipe Toggle Drawer */}
        {showRecipes && (
          <aside className="flex h-fit flex-col rounded-lg border border-line bg-surface" aria-label="Hook policy recipes">
            <header className="flex items-center justify-between border-b border-line px-4 py-2.5">
              <h3 className="flex items-center gap-2 text-[12px] font-medium text-fg-muted">
                <SlidersHorizontal className="h-3.5 w-3.5 text-fg-faint" />
                Guardrail recipes
              </h3>
              {isViewer && <Badge tone="faint">read-only</Badge>}
            </header>
            <ul className="divide-y divide-line">
              {mergedPolicies.map((p) => {
                const busy = busyRule === p.ruleKey;
                return (
                  <li key={p.ruleKey} className="space-y-2 px-4 py-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-medium text-fg">{p.name}</div>
                        <p className="mt-0.5 text-[11.5px] leading-relaxed text-fg-subtle">{p.description}</p>
                      </div>
                      <Switch
                        label={`Toggle ${p.name}`}
                        checked={p.enabled}
                        disabled={isViewer || busy}
                        onChange={(enabled) => updatePolicy(p.ruleKey, { enabled })}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <Badge tone={hookEventTone(p.eventType)} className="h-[18px] text-[10px]">
                        {p.eventType}
                      </Badge>
                      <select
                        aria-label={`Decision mode for ${p.name}`}
                        disabled={isViewer || busy}
                        value={p.action}
                        onChange={(e) => updatePolicy(p.ruleKey, { action: e.target.value as HookDecision })}
                        className="rounded border border-line-strong bg-canvas px-2 py-0.5 mono text-[11px] text-fg-muted disabled:opacity-50"
                      >
                        <option value="deny">action: deny</option>
                        <option value="ask">action: ask</option>
                        <option value="allow">action: allow</option>
                      </select>
                    </div>
                  </li>
                );
              })}
            </ul>
          </aside>
        )}
      </div>
    </div>
  );
};

const HandoffTimelineRow: React.FC<{
  handoff: HandoffRecord;
  task: Task | undefined;
  onSelectTask: (id: string) => void;
}> = ({ handoff, task, onSelectTask }) => (
  <li className="flex items-start gap-3 bg-run/[0.03] px-4 py-3">
    <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-run/30 bg-run/10 text-run">
      <ArrowRightLeft className="h-3.5 w-3.5" />
    </span>
    <div className="min-w-0 flex-1 space-y-1">
      <div className="flex flex-wrap items-center gap-2 text-[12px]">
        <Badge tone="run" className="h-[18px] text-[10px]">
          Handoff
        </Badge>
        <span className="font-medium text-fg">{handoff.fromName}</span>
        <span className="text-fg-faint">→</span>
        <span className="font-medium text-fg">{handoff.toName}</span>
        {task && (
          <button
            type="button"
            onClick={() => onSelectTask(task.id)}
            className="truncate text-fg-subtle underline decoration-line-strong underline-offset-2 hover:text-fg"
          >
            {task.title}
          </button>
        )}
        <span className="ml-auto shrink-0 text-[11px] text-fg-faint">{relativeTime(handoff.createdAt)}</span>
      </div>
      <p className="text-[12.5px] leading-relaxed text-fg-muted">{handoff.summary}</p>
      {handoff.branchName && (
        <div className="mono text-[11px] text-fg-faint">branch {handoff.branchName}</div>
      )}
      {handoff.decisions.length > 0 && (
        <ul className="space-y-0.5 border-l border-line-strong pl-3 pt-1 text-[11.5px] text-fg-subtle">
          {handoff.decisions.map((d, i) => (
            <li key={i}>{d}</li>
          ))}
        </ul>
      )}
    </div>
  </li>
);

const HookEventRow: React.FC<{
  projectId: string;
  event: HookEvent;
  task: Task | undefined;
  comments: AnchoredComment[];
  isViewer: boolean;
  composerOpen: boolean;
  onToggleComposer: () => void;
  onSelectTask: (id: string) => void;
  onCommentAdded: (c: AnchoredComment) => void;
  onCommentUpdated: (c: AnchoredComment) => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}> = ({
  projectId,
  event,
  task,
  comments,
  isViewer,
  composerOpen,
  onToggleComposer,
  onSelectTask,
  onCommentAdded,
  onCommentUpdated,
  notify,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState('');
  const [sendToAgent, setSendToAgent] = useState(true);
  const [posting, setPosting] = useState(false);

  const decision = hookDecisionMeta(event.decision);
  const formattedJson = useMemo(() => {
    if (!event.payloadJson) return null;
    try {
      return JSON.stringify(JSON.parse(event.payloadJson), null, 2);
    } catch {
      return event.payloadJson;
    }
  }, [event.payloadJson]);

  const submitComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.trim()) return;
    setPosting(true);
    try {
      const created = await api.createComment({
        projectId,
        missionId: event.missionId,
        taskId: event.taskId,
        targetType: 'hook-event',
        targetId: event.id,
        body: draft.trim(),
        sendToAgent,
      });
      onCommentAdded(created);
      setDraft('');
      onToggleComposer();
      notify('ok', sendToAgent ? 'Comment anchored & sent to agent.' : 'Comment anchored.');
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setPosting(false);
    }
  };

  const toggleResolved = async (comment: AnchoredComment) => {
    try {
      const updated = await api.updateComment(comment.id, { resolved: !comment.resolved });
      onCommentUpdated(updated);
    } catch (err) {
      notify('err', (err as Error).message);
    }
  };

  return (
    <li className="px-4 py-3">
      <div className="flex items-start gap-2.5">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="mt-0.5 text-fg-faint hover:text-fg"
          aria-label="Toggle payload JSON"
        >
          <ChevronRight className={cx('h-3.5 w-3.5 transition-transform', expanded && 'rotate-90')} />
        </button>

        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2 text-[12px]">
            <Dot tone={hookEventTone(event.eventType)} />
            <span className="font-medium text-fg">{event.eventType}</span>
            <Badge tone={decision.tone} className="h-[18px] mono text-[10px] uppercase">
              {decision.label}
            </Badge>
            {event.toolName && <span className="mono text-[11px] text-fg-muted">{event.toolName}</span>}
            {event.agentName && <span className="text-[11.5px] text-fg-subtle">{event.agentName}</span>}
            {event.durationMs !== null && (
              <span className="mono text-[10.5px] tabular-nums text-fg-faint">{duration(event.durationMs)}</span>
            )}
            <span className="ml-auto shrink-0 text-[11px] text-fg-faint">{relativeTime(event.createdAt)}</span>
          </div>

          <p className="text-[12.5px] leading-relaxed text-fg-muted">{event.summary}</p>

          <div className="flex flex-wrap items-center gap-2">
            {event.targetPath && <PathChip path={event.targetPath} tone={event.decision === 'deny' ? 'bad' : 'default'} />}
            {event.command && (
              <code className="inline-flex max-w-full items-center gap-1 truncate rounded border border-line-strong bg-canvas px-2 py-0.5 mono text-[11px] text-fg-muted">
                <Terminal className="h-3 w-3 shrink-0 text-fg-faint" />
                <span className="truncate">{event.command}</span>
              </code>
            )}
            {task && (
              <button
                type="button"
                onClick={() => onSelectTask(task.id)}
                className="text-[11.5px] text-fg-subtle underline decoration-line-strong underline-offset-2 hover:text-fg"
              >
                {task.title}
              </button>
            )}
            {!isViewer && (
              <button
                type="button"
                onClick={onToggleComposer}
                className="ml-auto inline-flex items-center gap-1 text-[11.5px] text-fg-faint hover:text-fg"
              >
                <MessageSquarePlus className="h-3 w-3" />
                Comment{comments.length > 0 ? ` (${comments.length})` : ''}
              </button>
            )}
          </div>

          {expanded && formattedJson && (
            <pre className="mt-2 max-h-56 overflow-auto rounded-md border border-line bg-canvas p-3 mono text-[11px] leading-relaxed text-fg-muted">
              {formattedJson}
            </pre>
          )}

          {/* Anchored comment thread */}
          {comments.length > 0 && (
            <ul className="mt-2 space-y-1.5 border-l-2 border-line-strong pl-3">
              {comments.map((c) => (
                <li
                  key={c.id}
                  className={cx(
                    'flex items-start justify-between gap-2 rounded-md border px-2.5 py-1.5 text-[12px]',
                    c.resolved ? 'border-line bg-canvas/50 opacity-65' : 'border-line-strong bg-canvas',
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-[11px]">
                      <span className="font-medium text-fg">{c.authorName}</span>
                      <span className="text-fg-faint">{relativeTime(c.createdAt)}</span>
                      {c.resolved && <Badge tone="ok" className="h-4 text-[9.5px]">resolved</Badge>}
                    </div>
                    <p className="mt-0.5 text-fg-muted">{c.body}</p>
                  </div>
                  {!isViewer && (
                    <button
                      type="button"
                      onClick={() => toggleResolved(c)}
                      title={c.resolved ? 'Reopen thread' : 'Resolve thread'}
                      className="rounded p-1 text-fg-faint hover:bg-hover hover:text-ok"
                    >
                      <Check className="h-3.5 w-3.5" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}

          {/* Inline comment composer */}
          {composerOpen && !isViewer && (
            <form onSubmit={submitComment} className="mt-2 space-y-2 rounded-md border border-line-strong bg-canvas p-2.5">
              <textarea
                rows={2}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="Add feedback anchored to this hook event…"
                className="field min-h-[52px] resize-y text-[12px]"
                autoFocus
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-center gap-1.5 text-[11.5px] text-fg-subtle">
                  <input
                    type="checkbox"
                    checked={sendToAgent}
                    onChange={(e) => setSendToAgent(e.target.checked)}
                    className="accent-[#539bf5]"
                  />
                  Send to @agent
                </label>
                <div className="flex items-center gap-1.5">
                  <Button size="sm" variant="ghost" onClick={onToggleComposer}>
                    Cancel
                  </Button>
                  <Button size="sm" variant="primary" type="submit" icon={<Send className="h-3 w-3" />} busy={posting} disabled={!draft.trim()}>
                    Post
                  </Button>
                </div>
              </div>
            </form>
          )}
        </div>
      </div>
    </li>
  );
};
