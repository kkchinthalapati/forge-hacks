import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentSession, ProviderInfo, RoomParticipant, Task } from '@forge/protocol';
import { ArrowDown, ArrowRightLeft, ChevronRight, Copy, Cpu, RotateCcw, Send, Square, Terminal } from 'lucide-react';
import { api } from '../lib/api.ts';
import { copyText } from '../lib/clipboard.ts';
import { stripAnsi } from '../lib/ansi.ts';
import { buildMentionItems, mergeSessionOutput } from '../lib/mentions.ts';
import { agentStateMeta, duration, isSimulatorProvider, providerReadinessMeta, relativeTime } from '../lib/status.ts';
import { MentionInput } from './MentionInput.tsx';
import { Button, Dot, EmptyState, IconButton, ParticipantAvatar, ReadinessBadge, SimulatorBadge, StatusBadge, WorktreeNotice, cx } from './ui.tsx';

interface FleetPanelProps {
  providers: ProviderInfo[];
  sessions: AgentSession[];
  tasks: Task[];
  participants: RoomParticipant[];
  liveOutputs: Record<string, string>;
  focusTaskId: string | null;
  isViewer: boolean;
  onSelectTask: (id: string) => void;
  onSendStdin: (sessionId: string, input: string) => boolean;
  onHandoff: (task: Task | null, session: AgentSession) => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}

const LIVE_STATES = new Set<AgentSession['state']>(['starting', 'running', 'verifying', 'waiting-input', 'waiting-approval']);

function useNow(active: boolean, ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [active, ms]);
  return Math.max(now, Date.now());
}

export const FleetPanel: React.FC<FleetPanelProps> = ({
  providers,
  sessions,
  tasks,
  participants,
  liveOutputs,
  focusTaskId,
  isViewer,
  onSelectTask,
  onSendStdin,
  onHandoff,
  notify,
}) => {
  const ordered = useMemo(
    () =>
      sessions.slice().sort((a, b) => {
        const la = LIVE_STATES.has(a.state) ? 1 : 0;
        const lb = LIVE_STATES.has(b.state) ? 1 : 0;
        return lb - la || b.startedAt - a.startedAt;
      }),
    [sessions],
  );
  const taskById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const mentionItems = useMemo(() => buildMentionItems(sessions, participants, tasks), [sessions, participants, tasks]);

  const focusSession = focusTaskId ? ordered.find((s) => s.taskId === focusTaskId) : undefined;
  const [selectedId, setSelectedId] = useState<string | null>(focusSession?.id ?? null);
  useEffect(() => {
    if (focusSession) setSelectedId(focusSession.id);
  }, [focusSession?.id]);

  const active = ordered.find((s) => s.id === selectedId) ?? ordered[0] ?? null;
  const liveCount = ordered.filter((s) => LIVE_STATES.has(s.state)).length;
  const now = useNow(liveCount > 0);

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 max-md:h-auto max-md:shrink-0">
      <ProviderStrip providers={providers} />
      <WorktreeNotice className="shrink-0 py-1.5 text-[11px]" />

      {ordered.length === 0 ? (
        <EmptyState
          className="flex-1"
          icon={<Terminal className="h-6 w-6" />}
          title="No agents have run yet"
          body="Approve a mission plan and each task launches its own agent in an isolated Git worktree. Live output streams here."
        />
      ) : (
        <div className="flex min-h-0 flex-1 gap-3 max-md:flex-none max-md:flex-col">
          <section className="flex w-[290px] shrink-0 flex-col max-md:w-full rounded-lg border border-line bg-surface">
            <header className="flex items-center justify-between border-b border-line px-3.5 py-2">
              <h3 className="text-[12px] font-medium text-fg-muted">
                Sessions <span className="text-fg-faint">{ordered.length}</span>
              </h3>
              {liveCount > 0 && (
                <span className="flex items-center gap-1.5 text-[11.5px] text-run">
                  <Dot tone="run" live /> {liveCount} live
                </span>
              )}
            </header>
            <ul className="min-h-0 flex-1 overflow-y-auto p-1 max-md:max-h-56">
              {ordered.map((s) => {
                const st = agentStateMeta(s.state);
                const sel = active?.id === s.id;
                const task = s.taskId ? taskById.get(s.taskId) : undefined;
                const elapsed = (s.endedAt ?? now) - s.startedAt;
                const pStatus =
                  s.state === 'waiting-approval' || s.state === 'waiting-input'
                    ? 'waiting'
                    : LIVE_STATES.has(s.state)
                      ? 'working'
                      : 'offline';
                return (
                  <li key={s.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedId(s.id)}
                      aria-current={sel ? 'true' : undefined}
                      className={cx(
                        'flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors',
                        sel ? 'bg-hover' : 'hover:bg-raised',
                      )}
                    >
                      <ParticipantAvatar
                        name={s.name}
                        kind="agent"
                        color={s.state === 'waiting-approval' ? 'var(--color-needs)' : 'var(--color-run)'}
                        status={pStatus}
                        size="sm"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className={cx('min-w-0 flex-1 truncate text-[12.5px]', sel ? 'text-fg font-medium' : 'text-fg-muted')}>
                            {task?.title ?? s.name}
                          </span>
                          {isSimulatorProvider(s.providerId, providers) && <SimulatorBadge className="h-4 px-1 text-[9px]" label="SIM" />}
                        </span>
                        <span className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-fg-faint">
                          <span className="truncate">
                            {providers.find((p) => p.id === s.providerId)?.name ?? s.providerId} · {st.label.toLowerCase()}
                          </span>
                          <span className="shrink-0 mono tabular-nums">
                            {LIVE_STATES.has(s.state) ? duration(elapsed) : relativeTime(s.endedAt ?? s.startedAt, now)}
                          </span>
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          {active && (
            <SessionTerminal
              session={active}
              task={active.taskId ? taskById.get(active.taskId) : undefined}
              providerName={providers.find((p) => p.id === active.providerId)?.name ?? active.providerId}
              isSimulated={isSimulatorProvider(active.providerId, providers)}
              liveOutput={liveOutputs[active.id]}
              mentionItems={mentionItems}
              isViewer={isViewer}
              now={now}
              onSelectTask={onSelectTask}
              onSendStdin={onSendStdin}
              onHandoff={() => onHandoff(active.taskId ? taskById.get(active.taskId) ?? null : null, active)}
              notify={notify}
            />
          )}
        </div>
      )}
    </div>
  );
};

const SessionTerminal: React.FC<{
  session: AgentSession;
  task: Task | undefined;
  providerName: string;
  isSimulated: boolean;
  liveOutput: string | undefined;
  mentionItems: ReturnType<typeof buildMentionItems>;
  isViewer: boolean;
  now: number;
  onSelectTask: (id: string) => void;
  onSendStdin: (sessionId: string, input: string) => boolean;
  onHandoff: () => void;
  notify: (kind: 'ok' | 'err', text: string) => void;
}> = ({
  session,
  task,
  providerName,
  isSimulated,
  liveOutput,
  mentionItems,
  isViewer,
  now,
  onSelectTask,
  onSendStdin,
  onHandoff,
  notify,
}) => {
  const termRef = useRef<HTMLPreElement>(null);
  const [follow, setFollow] = useState(true);
  const [stopping, setStopping] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [stdinDraft, setStdinDraft] = useState('');
  const st = agentStateMeta(session.state);
  const live = LIVE_STATES.has(session.state);

  // Overlap-aware merge of capped snapshot outputTail and streamed liveOutput.
  const raw = useMemo(() => mergeSessionOutput(session.outputTail, liveOutput), [session.outputTail, liveOutput]);
  const output = useMemo(() => stripAnsi(raw), [raw]);

  useEffect(() => {
    setFollow(true);
  }, [session.id]);

  useEffect(() => {
    const el = termRef.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [output, follow, session.id]);

  const onScroll = () => {
    const el = termRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (atBottom !== follow) setFollow(atBottom);
  };

  const stop = async () => {
    setStopping(true);
    try {
      await api.stopSession(session.id);
      notify('ok', 'Stop requested.');
    } catch (e) {
      notify('err', (e as Error).message);
    } finally {
      setStopping(false);
    }
  };

  const recover = async () => {
    setRecovering(true);
    try {
      const res = await api.recoverSession(session.id);
      if (res.recovered) notify('ok', 'Session recovered.');
      else notify('err', res.reason ?? 'Could not recover session automatically.');
    } catch (e) {
      notify('err', (e as Error).message);
    } finally {
      setRecovering(false);
    }
  };

  const submitStdin = () => {
    if (!stdinDraft.trim()) return;
    const ok = onSendStdin(session.id, `${stdinDraft.trim()}\n`);
    if (ok) {
      setStdinDraft('');
      notify('ok', 'Input sent to agent stdin.');
    } else {
      notify('err', 'WebSocket not connected — could not send stdin.');
    }
  };

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-line bg-canvas max-md:h-[420px] max-md:flex-none">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-surface px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <StatusBadge meta={st} />
          {isSimulated && <SimulatorBadge />}
          {task ? (
            <button type="button" onClick={() => onSelectTask(task.id)} className="truncate text-[13px] font-medium text-fg hover:underline">
              {task.title}
            </button>
          ) : (
            <span className="truncate text-[13px] font-medium text-fg">{session.name}</span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {!isViewer && (
            <Button size="sm" variant="ghost" icon={<ArrowRightLeft className="h-3.5 w-3.5" />} onClick={onHandoff}>
              Handoff
            </Button>
          )}
          <IconButton
            label="Copy output"
            onClick={() =>
              copyText(output)
                .then(() => notify('ok', 'Output copied.'))
                .catch(() => notify('err', 'Clipboard unavailable.'))
            }
          >
            <Copy className="h-3.5 w-3.5" />
          </IconButton>
          {live && !isViewer && (
            <Button size="sm" variant="danger" icon={<Square className="h-3 w-3" />} busy={stopping} onClick={stop}>
              Stop
            </Button>
          )}
          {session.state === 'stopped' && !isViewer && (
            <Button size="sm" variant="secondary" icon={<RotateCcw className="h-3 w-3" />} busy={recovering} onClick={recover}>
              Recover session
            </Button>
          )}
        </div>
      </header>
      <div className="flex shrink-0 flex-wrap gap-x-4 gap-y-1 border-b border-line bg-surface px-3.5 py-1.5 text-[11px] text-fg-faint">
        <span>{providerName}</span>
        {session.branchName && <span className="mono">{session.branchName}</span>}
        {session.pid !== null && <span className="mono">pid {session.pid}</span>}
        <span className="mono tabular-nums">{duration((session.endedAt ?? now) - session.startedAt)}</span>
        {session.exitCode !== null && <span className={cx('mono', session.exitCode === 0 ? 'text-ok' : 'text-bad')}>exit {session.exitCode}</span>}
        <span>brief via {session.briefDelivery}</span>
      </div>
      <div className="relative min-h-0 flex-1">
        <pre
          ref={termRef}
          onScroll={onScroll}
          className="absolute inset-0 overflow-auto whitespace-pre-wrap break-words px-4 py-3 mono text-[12px] leading-[1.6] text-fg-muted"
          aria-live={live ? 'polite' : undefined}
          aria-label="Agent output"
        >
          {output || <span className="text-fg-faint">{live ? 'Waiting for output…' : 'No output was captured for this session.'}</span>}
          {live && output && <span className="ml-0.5 inline-block h-3.5 w-1.5 translate-y-0.5 animate-pulse-soft bg-fg-subtle" aria-hidden="true" />}
        </pre>
        {!follow && (
          <button
            type="button"
            onClick={() => setFollow(true)}
            className="absolute bottom-3 right-4 flex items-center gap-1.5 rounded-md border border-line-strong bg-raised px-2.5 py-1 text-[11.5px] text-fg-muted shadow-lg hover:text-fg"
          >
            <ArrowDown className="h-3 w-3" /> Jump to latest
          </button>
        )}
      </div>

      {/* WS stdin input bar with @agent / @human / @task autocomplete */}
      {!isViewer && (
        <div className="flex shrink-0 items-center gap-2 border-t border-line bg-surface px-3 py-2">
          <span className="select-none mono text-[11px] text-fg-faint" aria-hidden="true">
            stdin&gt;
          </span>
          <MentionInput
            value={stdinDraft}
            onChange={setStdinDraft}
            items={mentionItems}
            disabled={!live}
            ariaLabel="Send stdin to agent session"
            placeholder={live ? 'Send input or type @agent / @human / @task…' : 'Session exited — stdin closed'}
            onSubmitShortcut={submitStdin}
            className="mono text-[12px]"
          />
          <Button
            size="sm"
            variant="secondary"
            disabled={!live || !stdinDraft.trim()}
            icon={<Send className="h-3.5 w-3.5" />}
            onClick={submitStdin}
          >
            Send
          </Button>
        </div>
      )}
    </section>
  );
};

const ProviderStrip: React.FC<{ providers: ProviderInfo[] }> = ({ providers }) => {
  const readyReal = providers.filter((p) => {
    const rm = providerReadinessMeta(p);
    return !rm.isSimulator && rm.readiness === 'ready';
  });
  return (
    <details className="group shrink-0 rounded-lg border border-line bg-surface">
      <summary className="flex items-center gap-3 px-3.5 py-2.5 text-[12.5px]">
        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-fg-faint transition-transform group-open:rotate-90" />
        <Cpu className="h-3.5 w-3.5 shrink-0 text-fg-faint" />
        <span className="text-fg-muted">Agent providers</span>
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 max-md:hidden">
          {providers.map((p) => {
            const rm = providerReadinessMeta(p);
            return (
              <span key={p.id} className={cx('flex items-center gap-1.5 text-[12px]', rm.readiness === 'missing' ? 'text-fg-faint' : 'text-fg-muted')}>
                <Dot tone={rm.tone} />
                {p.name}
                {rm.isSimulator && <span className="text-[10px] font-semibold text-warn">SIM</span>}
              </span>
            );
          })}
        </span>
        <span className="shrink-0 text-[11.5px] text-fg-subtle max-md:ml-auto">
          {readyReal.length} real provider{readyReal.length === 1 ? '' : 's'} ready
        </span>
      </summary>
      <ul className="grid gap-px border-t border-line bg-line sm:grid-cols-2 lg:grid-cols-3">
        {providers.map((p) => {
          const rm = providerReadinessMeta(p);
          return (
            <li key={p.id} className="bg-surface px-3.5 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12.5px] font-medium text-fg">{p.name}</span>
                <ReadinessBadge provider={p} />
              </div>
              <p className="mt-1 truncate mono text-[11px] text-fg-subtle" title={rm.hint}>
                {p.installed ? (p.resolvedPath ?? p.command) : rm.hint}
              </p>
            </li>
          );
        })}
      </ul>
    </details>
  );
};
