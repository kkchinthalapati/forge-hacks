import React, { useEffect, useMemo, useState } from 'react';
import type {
  AgentMessage,
  AgentSession,
  ApprovalRequest,
  HandoffRecord,
  HookEvent,
  RoomParticipant,
  RoomRole,
  RoomState,
  ServerEvent,
  WorkspaceSnapshot,
} from '@forge/protocol';
import { ArrowRightLeft, ExternalLink, LogOut, Palette, Send, Shield, Users } from 'lucide-react';
import { useOpenApprovals } from '../lib/approvals.ts';
import { api, clearGuestSession, getGuestSession, setGuestSession } from '../lib/api.ts';
import { buildMentionItems } from '../lib/mentions.ts';
import { hookDecisionMeta, hookEventTone, relativeTime } from '../lib/status.ts';
import { MentionInput } from './MentionInput.tsx';
import { AppearanceModal } from './AppearanceModal.tsx';
import { ForgeMark, Wordmark } from './ForgeMark.tsx';
import { NeedsYouBanner } from './NeedsYouBanner.tsx';
import { Badge, Button, Dot, IconButton, ParticipantAvatar, RoleBadge, cx } from './ui.tsx';

const NO_SESSIONS: AgentSession[] = [];

interface JoinViewProps {
  onOpenDesktop: () => void;
}

export const JoinView: React.FC<JoinViewProps> = ({ onOpenDesktop }) => {
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const initialCode = (params.get('code') ?? '').toUpperCase();
  const initialToken = params.get('token') ?? '';

  const [session, setSession] = useState(() => getGuestSession());
  const [roomCode, setRoomCode] = useState(initialCode);
  const [joinToken, setJoinToken] = useState(initialToken);
  const [displayName, setDisplayName] = useState('');
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);

  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const [room, setRoom] = useState<RoomState | null>(null);
  const [hooks, setHooks] = useState<HookEvent[]>([]);
  const [handoffs, setHandoffs] = useState<HandoffRecord[]>([]);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [participants, setParticipants] = useState<RoomParticipant[]>([]);
  const [conn, setConn] = useState<'connecting' | 'live' | 'offline' | 'kicked'>('connecting');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [showAppearance, setShowAppearance] = useState(false);
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const notify = (kind: 'ok' | 'err', text: string) => {
    setToast({ kind, text });
    window.setTimeout(() => setToast(null), 4000);
  };

  // Allow vertical scroll on mobile companion route.
  useEffect(() => {
    document.body.classList.add('allow-scroll');
    return () => document.body.classList.remove('allow-scroll');
  }, []);

  const loadData = async () => {
    try {
      const snap = await api.snapshot();
      setSnapshot(snap);
      setApprovals(snap.approvals);
      setMessages(snap.messages);
      if (snap.hooks) setHooks(snap.hooks);
      if (snap.handoffs) setHandoffs(snap.handoffs);
      if (snap.participants) setParticipants(snap.participants);
      if (snap.room) setRoom(snap.room);
    } catch {
      /* fallback below */
    }
    api.listHookEvents({ limit: 50 }).then(setHooks).catch(() => {});
    api.listHandoffs().then(setHandoffs).catch(() => {});
    api.getRoom().then((r) => {
      setRoom(r);
      setParticipants(r.participants);
    }).catch(() => {});
  };

  // Live WebSocket once joined
  useEffect(() => {
    if (!session) return;
    void loadData();

    let ws: WebSocket | null = null;
    let disposed = false;
    let kicked = false;
    let retry = 0;
    let timer: number | null = null;

    const connect = () => {
      setConn('connecting');
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const url = `${proto}://${window.location.host}/ws?token=${encodeURIComponent(session.token)}&name=${encodeURIComponent(session.displayName)}`;
      ws = new WebSocket(url);
      ws.onopen = () => {
        ws?.send(JSON.stringify({ type: 'auth', token: session.token, displayName: session.displayName }));
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as ServerEvent;
          if (msg.type === 'ready') {
            retry = 0;
            setConn('live');
            if (msg.room) setRoom(msg.room);
            if (msg.room?.participants) setParticipants(msg.room.participants);
            void loadData();
          } else if (msg.type === 'state-changed') {
            void loadData();
          } else if (msg.type === 'hook-event') {
            setHooks((prev) => [msg.event, ...prev.filter((e) => e.id !== msg.event.id)].slice(0, 100));
          } else if (msg.type === 'presence-updated') {
            setParticipants(msg.participants);
          } else if (msg.type === 'room-updated') {
            setRoom(msg.room);
            setParticipants(msg.room.participants);
          } else if (msg.type === 'handoff-created') {
            setHandoffs((prev) => [msg.handoff, ...prev.filter((h) => h.id !== msg.handoff.id)]);
          }
        } catch {
          /* ignore */
        }
      };
      ws.onclose = (ev) => {
        if (disposed) return;
        if (ev.code === 4003) {
          kicked = true;
          setConn('kicked');
          clearGuestSession();
          setJoinError('Your room session expired or was removed by the host.');
          setSession(null);
          return;
        }
        if (kicked) return;
        setConn('offline');
        // Phones drop sockets easily; keep approvals current over HTTP until it reconnects.
        void loadData();
        timer = window.setTimeout(connect, Math.min(5000, 500 * 2 ** retry++));
      };
    };

    connect();
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      ws?.close();
    };
  }, [session?.token]);

  const submitJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!displayName.trim() || (!roomCode.trim() && !joinToken.trim())) return;
    setJoining(true);
    setJoinError(null);
    try {
      const res = await api.joinRoom({
        roomCode: roomCode.trim() || undefined,
        joinToken: joinToken.trim() || undefined,
        displayName: displayName.trim(),
      });
      const next = { token: res.token, displayName: res.participant.displayName, role: res.participant.role };
      setGuestSession(next);
      setRoom(res.room);
      setParticipants(res.room.participants);
      setSession(next);
    } catch (err) {
      setJoinError((err as Error).message);
    } finally {
      setJoining(false);
    }
  };

  const leave = () => {
    clearGuestSession();
    setSession(null);
  };

  const sendMessage = async () => {
    if (!draft.trim() || !snapshot?.activeProjectId) return;
    setSending(true);
    try {
      await api.sendMessage({
        projectId: snapshot.activeProjectId,
        toTarget: 'all',
        kind: 'message',
        body: draft.trim(),
      });
      setDraft('');
      notify('ok', 'Message sent to room.');
      void loadData();
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setSending(false);
    }
  };

  const openApprovals = useOpenApprovals(approvals, hooks, snapshot?.sessions ?? NO_SESSIONS, (a) =>
    notify('err', `Nobody answered "${a.command ?? a.title}" in time, so the agent moved on.`),
  );

  const mentionItems = useMemo(
    () => buildMentionItems(snapshot?.sessions ?? [], participants, snapshot?.tasks ?? []),
    [snapshot?.sessions, participants, snapshot?.tasks],
  );

  // Merge hooks + handoffs + messages into a compact mobile feed
  const feed = useMemo(() => {
    type Entry =
      | { kind: 'hook'; id: string; ts: number; data: HookEvent }
      | { kind: 'handoff'; id: string; ts: number; data: HandoffRecord }
      | { kind: 'msg'; id: string; ts: number; data: AgentMessage };
    const list: Entry[] = [
      ...hooks.slice(0, 25).map((h) => ({ kind: 'hook' as const, id: `h-${h.id}`, ts: h.createdAt, data: h })),
      ...handoffs.slice(0, 15).map((f) => ({ kind: 'handoff' as const, id: `f-${f.id}`, ts: f.createdAt, data: f })),
      ...messages.slice(-20).map((m) => ({ kind: 'msg' as const, id: `m-${m.id}`, ts: m.createdAt, data: m })),
    ];
    return list.sort((a, b) => b.ts - a.ts).slice(0, 40);
  }, [hooks, handoffs, messages]);

  if (!session) {
    return (
      <div className="flex min-h-full items-center justify-center bg-canvas px-4 py-10">
        <form onSubmit={submitJoin} className="w-full max-w-sm rounded-lg border border-line-strong bg-surface p-6">
          <Wordmark suffix="Room" />

          <h1 className="headline mt-7 text-[24px] leading-tight text-fg">Join a live session</h1>
          <p className="mt-1 text-[12.5px] leading-relaxed text-fg-subtle">
            Watch the agents work and approve their requests from here.
          </p>

          {joinError && (
            <p className="mt-4 rounded-md border border-bad/30 bg-bad/10 px-3 py-2 text-[12px] text-bad">{joinError}</p>
          )}

          <div className="mt-5 space-y-3.5">
            <div>
              <label htmlFor="join-name" className="mb-1.5 block text-[12px] font-medium text-fg-muted">
                Your name
              </label>
              <input
                id="join-name"
                className="field h-11 text-[16px]"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="e.g. Alex"
                autoFocus
                required
              />
            </div>

            <div>
              <label htmlFor="join-code" className="mb-1.5 block text-[12px] font-medium text-fg-muted">
                Room code
              </label>
              <input
                id="join-code"
                className="field h-11 mono text-[16px] uppercase tracking-[0.12em]"
                value={roomCode}
                onChange={(e) => setRoomCode(e.target.value.toUpperCase())}
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
              />
            </div>

            {joinToken ? (
              <p className="rounded-md border border-ok/25 bg-ok/10 px-3 py-1.5 text-[11.5px] text-ok">
                Your invite is ready. Add your name to join.
              </p>
            ) : (
              <p className="rounded-md border border-line bg-raised px-3 py-1.5 text-[11.5px] text-fg-subtle">
                The code alone isn't enough. Scan the QR code or open the invite link from the host's Share room window.
              </p>
            )}

            <Button
              type="submit"
              variant="primary"
              className="mt-1 h-11 w-full text-[14px]"
              busy={joining}
              disabled={!displayName.trim() || !joinToken.trim()}
            >
              Join room
            </Button>
          </div>
        </form>
      </div>
    );
  }

  const isViewer = (session.role as RoomRole) === 'viewer';

  return (
    <div className="mx-auto flex min-h-full max-w-2xl flex-col bg-canvas text-fg">
      {/* Sticky mobile header */}
      <header className="sticky top-0 z-20 flex items-center justify-between gap-2 border-b border-line bg-surface/95 px-3 pb-2.5 pt-[calc(0.625rem+env(safe-area-inset-top))] backdrop-blur sm:px-4 sm:pb-3 sm:pt-[calc(0.75rem+env(safe-area-inset-top))]">
        <div className="flex min-w-0 items-center gap-2 sm:gap-2.5">
          <ForgeMark size={28} />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate mono text-[12px] font-semibold text-fg sm:text-[12.5px]">{room?.roomCode ?? 'FORGE'}</span>
              <RoleBadge role={session.role} />
            </div>
            <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-fg-faint">
              <Dot tone={conn === 'live' ? 'ok' : conn === 'connecting' ? 'warn' : 'bad'} live={conn === 'connecting'} />
              <span className="shrink-0">{conn === 'live' ? 'Live' : conn === 'connecting' ? 'Connecting…' : 'Offline'}</span>
              <span className="truncate">· {session.displayName}</span>
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button variant="secondary" className="h-9" aria-label="Open desktop view" icon={<ExternalLink className="h-3.5 w-3.5" />} onClick={onOpenDesktop}>
            <span className="hidden sm:inline">Full app</span>
          </Button>
          <IconButton label="Appearance" className="h-9 w-9" onClick={() => setShowAppearance(true)}>
            <Palette className="h-4 w-4" />
          </IconButton>
          <IconButton label="Leave room" className="h-9 w-9" onClick={leave}>
            <LogOut className="h-4 w-4" />
          </IconButton>
        </div>
      </header>

      <main className="flex flex-1 flex-col gap-4 p-4 pb-24">
        {/* Big-tap Needs You approvals front & center */}
        <div className="sticky top-[calc(61px+env(safe-area-inset-top))] z-10 -mb-4 has-[section]:mb-0">
          <NeedsYouBanner
            open={openApprovals}
            all={approvals}
            isViewer={isViewer}
            taskTitle={(id) => snapshot?.tasks.find((t) => t.id === id)?.title}
            notify={notify}
            compact
          />
        </div>

        {/* Connected Avatars */}
        <section className="rounded-lg border border-line bg-surface p-3.5">
          <div className="mb-2.5 flex items-center gap-1.5 text-[11px] font-medium text-fg-faint">
            <Users className="h-3.5 w-3.5" />
            In this room ({participants.length})
          </div>
          <div className="flex flex-wrap gap-2">
            {participants.map((p) => (
              <div key={p.id} className="inline-flex items-center gap-2 rounded-full border border-line bg-canvas py-1 pl-1 pr-2.5">
                <ParticipantAvatar name={p.displayName} kind={p.kind} color={p.color} status={p.status} size="sm" />
                <span className="max-w-[120px] truncate text-[12px] text-fg-muted">{p.displayName}</span>
              </div>
            ))}
          </div>
        </section>

        {/* Live Hooks & Room Feed */}
        <section className="rounded-lg border border-line bg-surface">
          <header className="flex items-center gap-2 border-b border-line px-4 py-2.5 text-[12px] font-medium text-fg-muted">
            <Shield className="h-3.5 w-3.5 text-fg-faint" />
            Live feed
          </header>
          {feed.length === 0 ? (
            <p className="px-4 py-8 text-center text-[12.5px] text-fg-faint">Waiting for live hooks or room messages…</p>
          ) : (
            <ul className="divide-y divide-line">
              {feed.map((entry) => {
                if (entry.kind === 'hook') {
                  const dec = hookDecisionMeta(entry.data.decision);
                  return (
                    <li key={entry.id} className="space-y-1 px-4 py-3">
                      <div className="flex items-center gap-2 text-[11.5px]">
                        <Dot tone={hookEventTone(entry.data.eventType)} />
                        <span className="font-medium text-fg">{entry.data.eventType}</span>
                        <Badge tone={dec.tone} className="h-[18px] mono text-[10px] uppercase">
                          {dec.label}
                        </Badge>
                        <span className="ml-auto text-fg-faint">{relativeTime(entry.ts)}</span>
                      </div>
                      <p className="text-[12.5px] leading-relaxed text-fg-muted">{entry.data.summary}</p>
                    </li>
                  );
                }
                if (entry.kind === 'handoff') {
                  return (
                    <li key={entry.id} className="flex items-start gap-2.5 bg-run/[0.03] px-4 py-3">
                      <ArrowRightLeft className="mt-0.5 h-3.5 w-3.5 shrink-0 text-run" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 text-[11.5px]">
                          <span className="font-medium text-fg">{entry.data.fromName}</span>
                          <span className="text-fg-faint">→</span>
                          <span className="font-medium text-fg">{entry.data.toName}</span>
                          <span className="ml-auto text-fg-faint">{relativeTime(entry.ts)}</span>
                        </div>
                        <p className="mt-0.5 text-[12.5px] text-fg-muted">{entry.data.summary}</p>
                      </div>
                    </li>
                  );
                }
                return (
                  <li key={entry.id} className="px-4 py-3">
                    <div className="flex items-center gap-2 text-[11.5px]">
                      <span className="font-medium text-fg">{entry.data.fromName}</span>
                      <span className="text-fg-faint">{entry.data.kind}</span>
                      <span className="ml-auto text-fg-faint">{relativeTime(entry.ts)}</span>
                    </div>
                    <p className="mt-0.5 text-[12.5px] text-fg-muted">{entry.data.body}</p>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </main>

      {/* Bottom quick mention bar */}
      {!isViewer && (
        <div className="fixed bottom-0 left-0 right-0 border-t border-line bg-surface/95 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur">
          <div className="mx-auto flex max-w-2xl items-center gap-2">
            <MentionInput
              value={draft}
              onChange={setDraft}
              items={mentionItems}
              placeholder="Message room or type @agent…"
              ariaLabel="Quick message"
              onSubmitShortcut={sendMessage}
              dropDirection="up"
              className="h-11 text-[16px]"
            />
            <Button
              variant="primary"
              className="h-11 w-11 px-0"
              busy={sending}
              disabled={!draft.trim() || !snapshot?.activeProjectId}
              onClick={sendMessage}
              aria-label="Send message"
            >
              <Send className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}

      {showAppearance && <AppearanceModal onClose={() => setShowAppearance(false)} notify={notify} />}

      {toast && (
        <div
          role={toast.kind === 'err' ? 'alert' : 'status'}
          className={cx(
            'fixed left-4 right-4 z-50 mx-auto max-w-md rounded-lg border border-line-strong bg-raised px-3.5 py-2.5 text-[13px] shadow-pop',
            isViewer ? 'bottom-4' : 'bottom-[calc(5rem+env(safe-area-inset-bottom))]',
            toast.kind === 'ok' ? 'text-fg' : 'text-bad',
          )}
        >
          {toast.text}
        </div>
      )}
    </div>
  );
};
