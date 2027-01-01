import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentSession,
  AnchoredComment,
  ApprovalRequest,
  CheckStatus,
  HandoffRecord,
  HookEvent,
  HookPolicy,
  Mission,
  RoomParticipant,
  RoomRole,
  RoomState,
  ServerEvent,
  Task,
  WorkspaceSnapshot,
} from '@forge/protocol';
import { CheckCircle2, Plus, X, XCircle } from 'lucide-react';
import {
  api,
  ApiError,
  captureTokenFromHash,
  clearGuestSession,
  clearStoredToken,
  getActiveAuth,
  isJoinRoute,
  setStoredToken,
  type AuditVerifyResponse,
  type OnboardingStatus,
} from './lib/api.ts';
import { focusNeedsYou, useOpenApprovals } from './lib/approvals.ts';
import { applyCachedPersonalization, applyPersonalization } from './lib/personalization.ts';
import { LIVE_TASK_STATUSES, missionStatusMeta, shortTaskTitle } from './lib/status.ts';
import type { NavView } from './lib/workflow.ts';
import { MissionView } from './components/MissionView.tsx';
import { TaskInspector } from './components/TaskInspector.tsx';
import { NAV, navItem } from './components/shell/nav.ts';
import { Sidebar, type Conn } from './components/shell/Sidebar.tsx';
import { TopBar } from './components/shell/TopBar.tsx';
import { Welcome } from './components/shell/Welcome.tsx';
import { MobileCompanionBar, type MobileCompanionTab } from './components/MobileCompanionBar.tsx';
import { CommandPalette } from './components/CommandPalette.tsx';
import { NeedsYouBanner } from './components/NeedsYouBanner.tsx';
import { Button, EmptyState, PageHeader, cx } from './components/ui.tsx';

// Everything outside the first screen loads on demand.
const TaskGraph = lazy(() => import('./components/TaskGraph.tsx').then((m) => ({ default: m.TaskGraph })));
const ReviewPanel = lazy(() => import('./components/ReviewPanel.tsx').then((m) => ({ default: m.ReviewPanel })));
const FleetPanel = lazy(() => import('./components/FleetPanel.tsx').then((m) => ({ default: m.FleetPanel })));
const ContextPanel = lazy(() => import('./components/ContextPanel.tsx').then((m) => ({ default: m.ContextPanel })));
const ConflictsPanel = lazy(() => import('./components/ConflictsPanel.tsx').then((m) => ({ default: m.ConflictsPanel })));
const HooksPanel = lazy(() => import('./components/HooksPanel.tsx').then((m) => ({ default: m.HooksPanel })));
const MissionReplay = lazy(() => import('./components/MissionReplay.tsx').then((m) => ({ default: m.MissionReplay })));
const CollabIdePanel = lazy(() => import('./components/CollabIdePanel.tsx').then((m) => ({ default: m.CollabIdePanel })));
const WorkbenchPanel = lazy(() => import('./components/WorkbenchPanel.tsx').then((m) => ({ default: m.WorkbenchPanel })));
const AgentsAutomationPanel = lazy(() => import('./components/AgentsAutomationPanel.tsx').then((m) => ({ default: m.AgentsAutomationPanel })));
const DesignFeedbackBrowser = lazy(() => import('./components/DesignFeedbackBrowser.tsx').then((m) => ({ default: m.DesignFeedbackBrowser })));
const PluginsPanel = lazy(() => import('./components/PluginsPanel.tsx').then((m) => ({ default: m.PluginsPanel })));
const SshWorkspacesPanel = lazy(() => import('./components/SshWorkspacesPanel.tsx').then((m) => ({ default: m.SshWorkspacesPanel })));
const JoinView = lazy(() => import('./components/JoinView.tsx').then((m) => ({ default: m.JoinView })));
const AuthGate = lazy(() => import('./components/AuthGate.tsx').then((m) => ({ default: m.AuthGate })));
const Onboarding = lazy(() => import('./components/Onboarding.tsx').then((m) => ({ default: m.Onboarding })));
const TaskEditor = lazy(() => import('./components/TaskEditor.tsx').then((m) => ({ default: m.TaskEditor })));
const ShareRoomModal = lazy(() => import('./components/ShareRoomModal.tsx').then((m) => ({ default: m.ShareRoomModal })));
const HandoffModal = lazy(() => import('./components/HandoffModal.tsx').then((m) => ({ default: m.HandoffModal })));
const AppearanceModal = lazy(() => import('./components/AppearanceModal.tsx').then((m) => ({ default: m.AppearanceModal })));
const MissionModal = lazy(() => import('./components/Modals.tsx').then((m) => ({ default: m.MissionModal })));
const ProjectModal = lazy(() => import('./components/Modals.tsx').then((m) => ({ default: m.ProjectModal })));

const Loading: React.FC<{ text?: string }> = ({ text = 'Loading…' }) => (
  <p role="status" className="py-6 text-[14px] text-fg-subtle">
    {text}
  </p>
);

type Toast = { id: number; kind: 'ok' | 'err'; text: string };
type EditorState = { mode: 'add' } | { mode: 'edit'; task: Task } | null;
type HandoffState = { task: Task | null; session?: AgentSession | null } | null;

const MOBILE_TAB: Partial<Record<NavView, MobileCompanionTab>> = {
  mission: 'mission',
  review: 'review',
  collab: 'collab',
  workbench: 'workbench',
  fleet: 'agents',
  'agents-auto': 'agents',
  'design-browser': 'preview',
  plugins: 'plugins',
  ssh: 'ssh',
};
const NO_APPROVALS: ApprovalRequest[] = [];
const NO_SESSIONS: AgentSession[] = [];
const VALID_VIEWS: ReadonlySet<string> = new Set(NAV.map((n) => n.id));
const INSPECTOR_VIEWS: ReadonlySet<NavView> = new Set(['mission', 'graph', 'conflicts', 'hooks']);

export const App: React.FC = () => {
  // Cached density/motion first (pre-login), then the saved profile overrides it below.
  useEffect(() => { applyCachedPersonalization(); }, []);
  const [joinMode, setJoinMode] = useState<boolean>(() => isJoinRoute());
  const [auth, setAuth] = useState(() => {
    captureTokenFromHash();
    return getActiveAuth();
  });
  const [authError, setAuthError] = useState<string | null>(null);
  const [loginEmail, setLoginEmail] = useState('');
  // 'loading' until the host answers; null when onboarding does not apply (guests, hosts without it).
  const [onboarding, setOnboarding] = useState<OnboardingStatus | 'loading' | null>('loading');
  const [onboardingSkipped, setOnboardingSkipped] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('forge.onboarding.skipped') === '1';
    } catch {
      return false;
    }
  });
  const [selfParticipant, setSelfParticipant] = useState<RoomParticipant | null>(null);

  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [activeMissionId, setActiveMissionId] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [view, setView] = useState<NavView>('mission');

  const [liveOutputs, setLiveOutputs] = useState<Record<string, string>>({});
  const [liveVerification, setLiveVerification] = useState<
    Record<string, Array<{ checkName: string; status: CheckStatus | 'running' }>>
  >({});
  const [hookEvents, setHookEvents] = useState<HookEvent[]>([]);
  const [hookPolicies, setHookPolicies] = useState<HookPolicy[]>([]);
  const [participants, setParticipants] = useState<RoomParticipant[]>([]);
  const [room, setRoom] = useState<RoomState | null>(null);
  const [comments, setComments] = useState<AnchoredComment[]>([]);
  const [handoffs, setHandoffs] = useState<HandoffRecord[]>([]);
  const [followingId, setFollowingId] = useState<string | null>(null);

  const [toasts, setToasts] = useState<Toast[]>([]);
  const [conn, setConn] = useState<Conn>('connecting');

  const [showProjectModal, setShowProjectModal] = useState(false);
  const [showMissionModal, setShowMissionModal] = useState(false);
  const [showShareModal, setShowShareModal] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  const [showAppearance, setShowAppearance] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [handoffState, setHandoffState] = useState<HandoffState>(null);
  const [editor, setEditor] = useState<EditorState>(null);
  const [approving, setApproving] = useState(false);
  const [auditState, setAuditState] = useState<AuditVerifyResponse | null>(null);
  const [verifyingAudit, setVerifyingAudit] = useState(false);
  const [probingGate, setProbingGate] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const projectRef = useRef<string | null>(null);
  const missionRef = useRef<string | null>(null);
  const prevProjectRef = useRef<string | null>(null);
  projectRef.current = activeProjectId;
  missionRef.current = activeMissionId;

  const notify = useCallback((kind: 'ok' | 'err', text: string) => {
    const id = Date.now() + Math.random();
    setToasts((cur) => [...cur.slice(-3), { id, kind, text }]);
    window.setTimeout(() => setToasts((cur) => cur.filter((t) => t.id !== id)), kind === 'err' ? 7000 : 4000);
  }, []);

  const refresh = useCallback(
    async (pid?: string | null) => {
      try {
        const snap = await api.snapshot(pid === undefined ? projectRef.current : pid);
        setSnapshot(snap);
        if (snap.activeProjectId && snap.activeProjectId !== projectRef.current) {
          projectRef.current = snap.activeProjectId;
          setActiveProjectId(snap.activeProjectId);
        }
        const projectMissions = snap.missions.filter((m) => m.projectId === (snap.activeProjectId ?? projectRef.current));
        if (!projectMissions.some((m) => m.id === missionRef.current)) {
          const next = projectMissions[0]?.id ?? null;
          missionRef.current = next;
          setActiveMissionId(next);
        }
        if (snap.hooks) setHookEvents(snap.hooks);
        if (snap.hookPolicies) setHookPolicies(snap.hookPolicies);
        if (snap.participants) setParticipants(snap.participants);
        if (snap.room) {
          setRoom(snap.room);
          if (!snap.participants) setParticipants(snap.room.participants);
        }
        if (snap.comments) setComments(snap.comments);
        if (snap.handoffs) setHandoffs(snap.handoffs);
        setAuthError(null);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          if (auth.isGuest) {
            clearGuestSession();
          } else {
            clearStoredToken();
          }
          setAuth(getActiveAuth());
          setAuthError('That token was rejected or has expired. Reconnect with a valid host or invite token.');
        } else {
          notify('err', (err as Error).message);
        }
      }
    },
    [notify, auth.isGuest],
  );

  // Also hydrate multiplayer resources from dedicated endpoints when snapshot omits them.
  const refreshCollab = useCallback(async (pid: string | null) => {
    api
      .listHookEvents(pid ? { projectId: pid, limit: 150 } : { limit: 150 })
      .then(setHookEvents)
      .catch(() => {});
    api
      .listHookPolicies(pid)
      .then(setHookPolicies)
      .catch(() => {});
    api
      .getRoom()
      .then((r) => {
        setRoom(r);
        setParticipants(r.participants);
      })
      .catch(() => {});
    api
      .listComments(pid ? { projectId: pid } : undefined)
      .then(setComments)
      .catch(() => {});
    api
      .listHandoffs(pid ? { projectId: pid } : undefined)
      .then(setHandoffs)
      .catch(() => {});
  }, []);

  // Coalesce bursts of state-changed events into one fetch.
  const refreshTimer = useRef<number | null>(null);
  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current !== null) return;
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      void refresh();
    }, 120);
  }, [refresh]);

  // Prune liveOutputs, liveVerification, and auditState when switching projects so data never leaks.
  useEffect(() => {
    if (prevProjectRef.current && prevProjectRef.current !== activeProjectId) {
      setLiveOutputs({});
      setLiveVerification({});
      setAuditState(null);
    }
    prevProjectRef.current = activeProjectId;
  }, [activeProjectId]);

  useEffect(() => {
    if (joinMode || !auth.token) return;
    void refresh(activeProjectId);
    void refreshCollab(activeProjectId);
  }, [joinMode, auth.token, activeProjectId, refresh, refreshCollab]);

  // Owners resume signup/onboarding wherever they left off.
  useEffect(() => {
    if (joinMode || !auth.token) return;
    if (auth.isGuest) {
      setOnboarding(null);
      return;
    }
    let cancelled = false;
    let timer: number | null = null;
    setOnboarding('loading');
    const load = () => {
      api
        .onboardingStatus()
        .then((status) => !cancelled && setOnboarding(status))
        .catch((err: unknown) => {
          if (cancelled) return;
          // 401 is handled by refresh(); any other answer means this host has no onboarding.
          if (err instanceof ApiError && err.status < 500) setOnboarding(null);
          else timer = window.setTimeout(load, 1500);
        });
    };
    load();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [joinMode, auth.token, auth.isGuest]);

  const skipOnboarding = useCallback(() => {
    try {
      window.localStorage.setItem('forge.onboarding.skipped', '1');
    } catch {
      /* ignore storage errors */
    }
    setOnboardingSkipped(true);
  }, []);

  const resumeOnboarding = useCallback(() => {
    try {
      window.localStorage.removeItem('forge.onboarding.skipped');
    } catch {
      /* ignore storage errors */
    }
    setOnboardingSkipped(false);
  }, []);

  useEffect(() => {
    if (onboarding && onboarding !== 'loading') applyPersonalization(onboarding.onboarding.preferences);
  }, [onboarding]);

  const onboardingActive =
    !onboardingSkipped &&
    (onboarding === 'loading' || (onboarding !== null && (onboarding.needsSignup || onboarding.onboarding.nextStep !== null)));

  // WebSocket with strict `ready` handshake and `4003` stop-on-kick.
  useEffect(() => {
    if (joinMode || !auth.token) return;
    let ws: WebSocket | null = null;
    let retry = 0;
    let timer: number | null = null;
    let disposed = false;
    let haltedByAuth = false;

    const connect = () => {
      setConn('connecting');
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const qs = new URLSearchParams({ token: auth.token! });
      if (auth.displayName) qs.set('name', auth.displayName);
      ws = new WebSocket(`${proto}://${window.location.host}/ws?${qs.toString()}`);
      wsRef.current = ws;

      ws.onopen = () => {
        // Send auth frame for compatibility with both single-owner and room hosts.
        ws?.send(JSON.stringify({ type: 'auth', token: auth.token, displayName: auth.displayName ?? undefined }));
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as ServerEvent;
          switch (msg.type) {
            case 'ready':
              retry = 0;
              setConn('live');
              if (msg.participant) setSelfParticipant(msg.participant);
              if (msg.room) {
                setRoom(msg.room);
                setParticipants(msg.room.participants);
              }
              scheduleRefresh();
              break;
            case 'state-changed':
              scheduleRefresh();
              break;
            case 'session-output':
              setLiveOutputs((prev) => ({
                ...prev,
                [msg.sessionId]: ((prev[msg.sessionId] ?? '') + msg.chunk).slice(-48_000),
              }));
              break;
            case 'verification-progress':
              setLiveVerification((prev) => {
                const list = prev[msg.taskId] ?? [];
                const idx = list.findIndex((c) => c.checkName === msg.checkName);
                const nextList =
                  idx >= 0
                    ? list.map((c, i) => (i === idx ? { checkName: msg.checkName, status: msg.status } : c))
                    : [...list, { checkName: msg.checkName, status: msg.status }];
                return { ...prev, [msg.taskId]: nextList };
              });
              break;
            case 'hook-event':
              setHookEvents((prev) => [msg.event, ...prev.filter((e) => e.id !== msg.event.id)].slice(0, 200));
              if (msg.event.decision === 'ask') {
                scheduleRefresh();
              }
              break;
            case 'hook-policy-updated':
              setHookPolicies((prev) => {
                const idx = prev.findIndex((p) => p.ruleKey === msg.policy.ruleKey);
                if (idx >= 0) return prev.map((p, i) => (i === idx ? msg.policy : p));
                return [...prev, msg.policy];
              });
              break;
            case 'presence-updated':
              setParticipants(msg.participants);
              break;
            case 'comment-added':
              setComments((prev) => (prev.some((c) => c.id === msg.comment.id) ? prev : [...prev, msg.comment]));
              break;
            case 'comment-updated':
              setComments((prev) => prev.map((c) => (c.id === msg.comment.id ? msg.comment : c)));
              break;
            case 'handoff-created':
              setHandoffs((prev) => [msg.handoff, ...prev.filter((h) => h.id !== msg.handoff.id)]);
              break;
            case 'room-updated':
              setRoom(msg.room);
              setParticipants(msg.room.participants);
              break;
            case 'error':
              notify('err', msg.message);
              break;
            default:
              break;
          }
        } catch {
          /* ignore malformed frames */
        }
      };

      ws.onclose = (ev) => {
        if (wsRef.current === ws) wsRef.current = null;
        if (disposed) return;
        if (ev.code === 4003) {
          haltedByAuth = true;
          setConn('kicked');
          if (auth.isGuest) {
            clearGuestSession();
            setAuthError('Your session was removed or revoked by the room host.');
          } else {
            clearStoredToken();
            setAuthError('Invalid host token (4003). Paste the token printed by the FORGE host.');
          }
          setAuth(getActiveAuth());
          return;
        }
        if (haltedByAuth) return;
        setConn('offline');
        const delay = Math.min(5000, 500 * 2 ** retry++);
        timer = window.setTimeout(connect, delay);
      };
    };

    connect();
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      ws?.close();
    };
  }, [joinMode, auth.token, auth.displayName, auth.isGuest, scheduleRefresh, notify]);

  // Broadcast presence updates when view or selected task changes.
  useEffect(() => {
    if (conn !== 'live') return;
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        type: 'presence-update',
        activeView: view,
        activeTaskId: selectedTaskId,
        status: 'active',
      }),
    );
  }, [conn, view, selectedTaskId]);

  const authFetchRaw = useCallback(
    async (input: string, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      const token = getActiveAuth().token;
      if (token && !headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${token}`);
      }
      if (typeof init?.body === 'string' && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      return fetch(input, { ...init, headers });
    },
    [],
  );

  const authFetchJson = useCallback(
    async <T = unknown,>(url: string, init?: RequestInit): Promise<T> => {
      const res = await authFetchRaw(url, init);
      const text = await res.text();
      let data: unknown = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }
      if (!res.ok) {
        const msg =
          data && typeof data === 'object' && 'error' in data && typeof (data as { error?: unknown }).error === 'string'
            ? (data as { error: string }).error
            : `Request failed (${res.status})`;
        throw new ApiError(res.status, msg);
      }
      return data as T;
    },
    [authFetchRaw],
  );

  const sendStdin = useCallback((sessionId: string, input: string): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify({ type: 'stdin', sessionId, input }));
    return true;
  }, []);

  /* ---------- Role & Derived State ---------- */

  const currentRole: RoomRole = selfParticipant?.role ?? auth.role ?? 'host';
  const isViewer = currentRole === 'viewer';

  const activeProject = snapshot?.projects.find((p) => p.id === activeProjectId) ?? null;
  const projectMissions = useMemo(
    () => (snapshot?.missions ?? []).filter((m) => m.projectId === activeProjectId),
    [snapshot?.missions, activeProjectId],
  );
  const activeMission: Mission | null = projectMissions.find((m) => m.id === activeMissionId) ?? null;

  const missionTasks = useMemo(
    () => (snapshot?.tasks ?? []).filter((t) => activeMission && t.missionId === activeMission.id),
    [snapshot?.tasks, activeMission],
  );
  // For display only. The editor and handoff dialogs get the stored titles.
  const boardTasks = useMemo(
    () => missionTasks.map((t) => ({
        ...t,
        title: shortTaskTitle(t.title, activeMission?.title),
        planBaseline: t.planBaseline && { ...t.planBaseline, title: shortTaskTitle(t.planBaseline.title, activeMission?.title) },
      })),
    [missionTasks, activeMission?.title],
  );
  const missionTaskIds = useMemo(() => new Set(missionTasks.map((t) => t.id)), [missionTasks]);
  const missionConflicts = useMemo(
    () =>
      (snapshot?.conflicts ?? []).filter(
        (c) => c.projectId === activeProjectId && (!activeMission || c.missionId === activeMission.id || c.missionId === null),
      ),
    [snapshot?.conflicts, activeMission, activeProjectId],
  );
  const openConflicts = missionConflicts.filter((c) => c.status === 'open');
  const missionMessages = useMemo(
    () =>
      (snapshot?.messages ?? []).filter(
        (m) => activeMission && (m.missionId === activeMission.id || (m.taskId !== null && missionTaskIds.has(m.taskId))),
      ),
    [snapshot?.messages, activeMission, missionTaskIds],
  );
  const missionSessions = useMemo(
    () =>
      (snapshot?.sessions ?? []).filter(
        (s) => s.projectId === activeProjectId && (!activeMission || s.missionId === activeMission.id || (s.taskId !== null && missionTaskIds.has(s.taskId))),
      ),
    [snapshot?.sessions, activeProjectId, activeMission, missionTaskIds],
  );
  const allApprovals = snapshot?.approvals ?? NO_APPROVALS;
  const openApprovals = useOpenApprovals(allApprovals, hookEvents, snapshot?.sessions ?? NO_SESSIONS, (a) =>
    notify('err', `Nobody answered "${a.command ?? a.title}" in time, so the agent moved on without it.`),
  );
  // Plans are approved from Mission Control's "Next step", so the banner stays reserved for paused agents.
  const pausedApprovals = useMemo(() => openApprovals.filter((a) => a.kind !== 'plan'), [openApprovals]);
  const pausedTaskIds = useMemo(() => new Set(pausedApprovals.flatMap((a) => (a.taskId ? [a.taskId] : []))), [pausedApprovals]);
  const taskTitle = useCallback(
    (id: string) => {
      const task = snapshot?.tasks.find((t) => t.id === id);
      return task && shortTaskTitle(task.title, snapshot?.missions.find((m) => m.id === task.missionId)?.title);
    },
    [snapshot?.tasks, snapshot?.missions],
  );
  const projectHookEvents = useMemo(
    () => hookEvents.filter((e) => !activeProjectId || !e.projectId || e.projectId === activeProjectId),
    [hookEvents, activeProjectId],
  );
  const projectHandoffs = useMemo(
    () => handoffs.filter((h) => !activeProjectId || h.projectId === activeProjectId),
    [handoffs, activeProjectId],
  );
  const projectComments = useMemo(
    () => comments.filter((c) => !activeProjectId || c.projectId === activeProjectId),
    [comments, activeProjectId],
  );

  // Follow mode: sync view/task when followed participant moves.
  useEffect(() => {
    if (!followingId) return;
    const target = participants.find((p) => p.id === followingId);
    if (!target) {
      setFollowingId(null);
      return;
    }
    if (target.activeView && VALID_VIEWS.has(target.activeView)) {
      setView(target.activeView as NavView);
    }
    if (target.activeTaskId) {
      setSelectedTaskId(target.activeTaskId);
    }
  }, [followingId, participants]);

  const selectedTask = boardTasks.find((t) => t.id === selectedTaskId) ?? null;
  const readyCount = missionTasks.filter((t) => t.status === 'review').length;
  const liveCount = missionTasks.filter((t) => LIVE_TASK_STATUSES.has(t.status)).length;
  const hookAlertCount = projectHookEvents.filter((e) => e.decision === 'deny').length;
  const planMode = activeMission?.status === 'planning' || activeMission?.status === 'awaiting-approval';
  const canAddTask = !isViewer && Boolean(activeMission && activeMission.status !== 'completed' && activeMission.status !== 'cancelled');

  const badges: Partial<Record<NavView, { value: number; tone: 'warn' | 'ok' | 'run' | 'bad' | 'needs' }>> = {
    ...(planMode && missionTasks.length ? { mission: { value: 1, tone: 'warn' as const } } : {}),
    ...(openConflicts.length ? { conflicts: { value: openConflicts.length, tone: 'warn' as const } } : {}),
    ...(readyCount ? { review: { value: readyCount, tone: 'ok' as const } } : {}),
    ...(liveCount ? { fleet: { value: liveCount, tone: 'run' as const } } : {}),
    ...(pausedApprovals.length ? { hooks: { value: pausedApprovals.length, tone: 'needs' as const } } : {}),
  };

  /* ---------- Actions ---------- */

  const navigate = useCallback((next: NavView, taskId?: string) => {
    setFollowingId(null);
    setView(next);
    if (taskId) setSelectedTaskId(taskId);
  }, []);

  const selectTask = useCallback((id: string) => {
    setSelectedTaskId(id);
    setView((v) => (INSPECTOR_VIEWS.has(v) ? v : 'mission'));
  }, []);

  const followParticipant = (p: RoomParticipant) => {
    if (p.id === selfParticipant?.id) return;
    if (followingId === p.id) {
      setFollowingId(null);
      notify('ok', `Stopped following ${p.displayName}.`);
      return;
    }
    setFollowingId(p.id);
    if (p.activeView && VALID_VIEWS.has(p.activeView)) {
      setView(p.activeView as NavView);
    }
    if (p.activeTaskId) {
      setSelectedTaskId(p.activeTaskId);
    }
    notify('ok', `Following ${p.displayName}${p.activeView ? ` (${p.activeView})` : ''}.`);
  };

  const approve = async () => {
    if (!activeMission || isViewer) return;
    setApproving(true);
    try {
      await api.approveMission(activeMission.id, 'Approved via Mission Control');
      notify('ok', 'Plan approved. Agents are starting in isolated worktrees.');
      await refresh();
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setApproving(false);
    }
  };

  const openMission = (mission: Mission, count: number) => {
    missionRef.current = mission.id;
    setActiveMissionId(mission.id);
    setSelectedTaskId(null);
    setView('mission');
    notify('ok', `Proposed ${count} task${count === 1 ? '' : 's'}. Review the plan, then approve.`);
    void refresh();
  };

  const signOut = (notice: string | null) => {
    clearStoredToken();
    setSnapshot(null);
    setSelfParticipant(null);
    setAuthError(notice);
    setAuth(getActiveAuth());
  };

  const handleCommentAdded = useCallback((comment: AnchoredComment) => {
    setComments((prev) => (prev.some((c) => c.id === comment.id) ? prev : [...prev, comment]));
  }, []);

  const handleCommentUpdated = useCallback((comment: AnchoredComment) => {
    setComments((prev) => prev.map((c) => (c.id === comment.id ? comment : c)));
  }, []);

  const handlePolicyUpdated = useCallback((policy: HookPolicy) => {
    setHookPolicies((prev) => {
      const idx = prev.findIndex((p) => p.ruleKey === policy.ruleKey);
      if (idx >= 0) return prev.map((p, i) => (i === idx ? policy : p));
      return [...prev, policy];
    });
  }, []);

  const verifyAudit = useCallback(
    async (pid?: string | null) => {
      const targetId = pid ?? projectRef.current;
      if (!targetId) return;
      setVerifyingAudit(true);
      try {
        const res = await api.verifyAuditChain(targetId);
        setAuditState(res);
        notify(
          res.valid ? 'ok' : 'err',
          res.valid
            ? `Audit chain verified (${res.total} event${res.total === 1 ? '' : 's'}, SHA-256 ${res.headHash.slice(0, 10)}…).`
            : `Audit chain invalid${res.reason ? `: ${res.reason}` : '.'}`,
        );
      } catch (err) {
        notify('err', (err as Error).message);
      } finally {
        setVerifyingAudit(false);
      }
    },
    [notify],
  );

  const triggerApprovalProbe = useCallback(async () => {
    if (isViewer || !projectRef.current) return;
    setProbingGate(true);
    try {
      const res = await api.postHookEvent('PreToolUse', {
        eventType: 'PreToolUse',
        projectId: projectRef.current,
        toolName: 'Bash',
        command: 'npm install @forge/demo-probe',
        summary: 'Live approval gate check from Mission Control',
        waitForApprovalMs: 0,
      });
      if (res.event) {
        setHookEvents((prev) => [res.event, ...prev.filter((e) => e.id !== res.event.id)].slice(0, 200));
      }
      scheduleRefresh();
      if (res.decision === 'ask') {
        notify('ok', 'Approval gate fired: check Needs You banner across connected screens.');
      } else if (res.decision === 'deny') {
        notify('err', `Probe blocked by policy (${res.reason}).`);
      } else {
        notify('ok', 'Probe logged as allow. Enable "Require approval for shell commands" (action: ask) to pause in Needs You.');
      }
    } catch (err) {
      notify('err', (err as Error).message);
    } finally {
      setProbingGate(false);
    }
  }, [isViewer, notify, scheduleRefresh]);

  const togglePolicyByKey = useCallback(
    async (ruleKey: string, nextEnabled: boolean) => {
      if (isViewer || !projectRef.current) return;
      try {
        const updated = await api.updateHookPolicy(ruleKey, { enabled: nextEnabled, projectId: projectRef.current });
        handlePolicyUpdated(updated);
        notify('ok', `${updated.enabled ? 'Enabled' : 'Disabled'} guardrail "${updated.name}".`);
      } catch (err) {
        notify('err', (err as Error).message);
      }
    },
    [isViewer, handlePolicyUpdated, notify],
  );

  // Keyboard: Cmd/Ctrl+K opens command palette; 1–9 switch views; Esc closes mobile drawer or inspector.
  useEffect(() => {
    if (joinMode || !auth.token || onboardingActive) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setShowPalette((open) => !open);
        return;
      }
      const t = e.target as HTMLElement | null;
      // Inside the inspector's own empty message box, Esc still closes it.
      const emptyInspectorField = t instanceof HTMLInputElement && !t.value && t.closest('[data-inspector]');
      if (e.defaultPrevented) return;
      if (t && !(e.key === 'Escape' && emptyInspectorField) && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return;
      if (showPalette || showProjectModal || showMissionModal || showShareModal || showAppearance || handoffState || editor) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const idx = Number(e.key) - 1;
      if (idx >= 0 && idx < 9 && activeProject && (activeMission || !NAV[idx]!.needsMission)) {
        setFollowingId(null);
        setView(NAV[idx]!.id);
      } else if (e.key === 'Escape') {
        if (mobileNavOpen) {
          setMobileNavOpen(false);
        } else {
          setSelectedTaskId(null);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [joinMode, auth.token, onboardingActive, showPalette, showProjectModal, showMissionModal, showShareModal, showAppearance, handoffState, editor, mobileNavOpen, activeProject, activeMission]);

  /* ---------- /join Mobile Companion Route ---------- */

  if (joinMode) {
    return (
      <JoinView
        onOpenDesktop={() => {
          window.history.pushState(null, '', '/workspace');
          setAuth(getActiveAuth());
          setJoinMode(false);
        }}
      />
    );
  }

  /* ---------- Auth gate ---------- */

  if (!auth.token) {
    return (
      <AuthGate
        notice={authError}
        initialEmail={loginEmail}
        onToken={(t) => {
          setStoredToken(t);
          setAuth(getActiveAuth());
          setAuthError(null);
        }}
        onGoJoin={() => {
          window.history.pushState(null, '', '/join');
          setJoinMode(true);
        }}
      />
    );
  }

  /* ---------- Signup & onboarding ---------- */

  if (onboarding === 'loading') {
    return <div className="p-6"><Loading text="Connecting to host…" /></div>;
  }

  if (onboarding && onboardingActive) {
    return (
      <Onboarding
        status={onboarding}
        providers={snapshot?.providers ?? []}
        projects={snapshot?.projects ?? []}
        activeProject={activeProject}
        onStatus={setOnboarding}
        onProject={(project) => {
          setActiveProjectId(project.id);
          setActiveMissionId(null);
        }}
        onMission={openMission}
        onAccountExists={(email) => {
          setLoginEmail(email);
          signOut('This host already has an account. Log in to continue.');
        }}
        onSkip={skipOnboarding}
      />
    );
  }

  /* ---------- Main body ---------- */

  let body: React.ReactNode;
  if (!snapshot) {
    body = <Loading text="Connecting to host…" />;
  } else if (!activeProject) {
    body = <Welcome isViewer={isViewer} onOpen={() => setShowProjectModal(true)} />;
  } else if (view === 'context') {
    body = <ContextPanel projectId={activeProject.id} entries={snapshot.context} isViewer={isViewer} notify={notify} />;
  } else if (view === 'hooks') {
    body = (
      <HooksPanel
        projectId={activeProject.id}
        events={projectHookEvents}
        policies={hookPolicies}
        handoffs={projectHandoffs}
        comments={projectComments}
        tasks={boardTasks}
        isViewer={isViewer}
        auditState={auditState}
        verifyingAudit={verifyingAudit}
        probingGate={probingGate}
        onVerifyAudit={() => void verifyAudit(activeProject.id)}
        onTestApprovalGate={triggerApprovalProbe}
        onSelectTask={selectTask}
        onCommentAdded={handleCommentAdded}
        onCommentUpdated={handleCommentUpdated}
        onPolicyUpdated={handlePolicyUpdated}
        notify={notify}
      />
    );
  } else if (view === 'collab') {
    body = (
      <CollabIdePanel
        projectId={activeProject.id}
        missionId={activeMission?.id ?? null}
        taskId={selectedTask?.id ?? null}
        apiFetch={authFetchRaw}
        role={currentRole}
        currentUser={{
          id: selfParticipant?.id ?? 'host',
          name: selfParticipant?.displayName ?? auth.displayName ?? 'Host',
          role: currentRole,
        }}
      />
    );
  } else if (view === 'workbench') {
    body = (
      <WorkbenchPanel
        key={`${activeProject.id}:${selectedTask?.worktreePath ?? ''}`}
        projectId={activeProject.id}
        worktreePath={selectedTask?.worktreePath ?? null}
        ownedPaths={selectedTask?.ownedPaths}
        apiFetch={authFetchJson}
        role={currentRole}
      />
    );
  } else if (view === 'agents-auto') {
    body = (
      <AgentsAutomationPanel
        projectId={activeProject.id}
        missionId={activeMission?.id ?? null}
        apiFetch={authFetchJson}
        role={currentRole}
      />
    );
  } else if (view === 'design-browser') {
    const designTask = selectedTask ?? missionTasks[0] ?? null;
    if (!designTask || !activeMission) {
      body = (
        <div className="max-w-2xl">
          <EmptyState
              title="Select a mission task for Design Browser"
            body="Create a mission and select a task with a worktree to inspect its guarded localhost preview, logs, and revision-bound design annotations."
          />
        </div>
      );
    } else {
      body = (
        <DesignFeedbackBrowser
          projectId={activeProject.id}
          missionId={activeMission.id}
          taskId={designTask.id}
          worktreePath={designTask.worktreePath ?? activeProject.rootPath}
          branchName={designTask.branchName ?? activeProject.defaultBranch}
          commitHash={designTask.mergedCommit ?? null}
          apiFetch={authFetchJson}
          role={currentRole}
          onRepairTriggered={() => void refresh()}
        />
      );
    }
  } else if (view === 'replay') {
    body = activeMission ? (
      <MissionReplay key={activeMission.id} missionId={activeMission.id} onOpenTask={(id) => navigate('review', id)} />
    ) : (
      <EmptyState
        title="Nothing to replay yet"
        body="Run a mission first. Replay then steps through what each agent did, what the checks found and who approved what."
        action={
          !isViewer && (
            <Button variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setShowMissionModal(true)}>
              New mission
            </Button>
          )
        }
      />
    );
  } else if (view === 'plugins') {
    body = (
      <PluginsPanel
        projectId={activeProject.id}
        apiFetch={authFetchRaw}
        role={currentRole}
      />
    );
  } else if (view === 'ssh') {
    body = (
      <SshWorkspacesPanel
        projectId={activeProject.id}
        apiFetch={authFetchJson}
        role={currentRole}
      />
    );
  } else if (!activeMission) {
    body = (
      <div className="max-w-2xl">
        <EmptyState
          title={`${activeProject.name} is ready`}
          body="Start a mission: describe the outcome you want, and FORGE proposes a plan of parallel tasks with clear file ownership for you to review."
          action={
            !isViewer && (
              <Button variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setShowMissionModal(true)}>
                New mission
              </Button>
            )
          }
        />
      </div>
    );
  } else if (view === 'mission') {
    body = (
      <MissionView
        mission={activeMission}
        project={activeProject}
        tasks={boardTasks}
        providers={snapshot.providers}
        sessions={missionSessions}
        participants={participants}
        verifications={snapshot.verifications}
        comments={projectComments}
        openConflicts={openConflicts}
        pausedTaskIds={pausedTaskIds}
        messages={missionMessages}
        handoffs={projectHandoffs}
        hookEvents={projectHookEvents}
        liveOutputs={liveOutputs}
        selfId={selfParticipant?.id ?? null}
        selectedTaskId={selectedTaskId}
        approving={approving}
        isViewer={isViewer}
        onSelectTask={selectTask}
        onEditTask={(task) => setEditor({ mode: 'edit', task })}
        onAddTask={() => setEditor({ mode: 'add' })}
        onHandoffTask={(task) => setHandoffState({ task: missionTasks.find((t) => t.id === task.id) ?? task })}
        onApprove={approve}
        onNavigate={navigate}
        onFocusNeedsYou={focusNeedsYou}
        onRefresh={() => void refresh()}
        notify={notify}
      />
    );
  } else if (view === 'graph') {
    body = (
      <div className="flex flex-col gap-4">
        <PageHeader
          title="Task graph"
          description="Tasks in the same column run in parallel. Arrows show what each task waits for. Click a task to inspect it."
          actions={
            canAddTask && (
              <Button variant="secondary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setEditor({ mode: 'add' })}>
                Add task
              </Button>
            )
          }
        />
        <TaskGraph
          tasks={boardTasks}
          conflicts={missionConflicts}
          providers={snapshot.providers}
          selectedTaskId={selectedTaskId}
          onSelectTask={setSelectedTaskId}
        />
      </div>
    );
  } else if (view === 'conflicts') {
    body = (
      <ConflictsPanel
        projectId={activeProject.id}
        conflicts={missionConflicts}
        tasks={boardTasks}
        providers={snapshot.providers}
        isViewer={isViewer}
        onSelectTask={setSelectedTaskId}
        notify={notify}
      />
    );
  } else if (view === 'review') {
    body = (
      <ReviewPanel
        projectId={activeProject.id}
        mission={activeMission}
        tasks={boardTasks}
        providers={snapshot.providers}
        sessions={missionSessions}
        verifications={snapshot.verifications}
        comments={projectComments}
        handoffs={projectHandoffs}
        liveVerification={liveVerification}
        selectedTaskId={selectedTaskId}
        isViewer={isViewer}
        onSelectTask={setSelectedTaskId}
        onCommentAdded={handleCommentAdded}
        onCommentUpdated={handleCommentUpdated}
        onRefresh={() => void refresh()}
        notify={notify}
      />
    );
  } else {
    body = (
      <FleetPanel
        providers={snapshot.providers}
        sessions={missionSessions}
        tasks={boardTasks}
        participants={participants}
        liveOutputs={liveOutputs}
        focusTaskId={selectedTaskId}
        isViewer={isViewer}
        onSelectTask={selectTask}
        onSendStdin={sendStdin}
        onHandoff={(task, session) => setHandoffState({ task, session })}
        notify={notify}
      />
    );
  }

  const current = navItem(view);
  const fullHeight = Boolean(current.fullHeight);
  const missionScoped = current.needsMission || view === 'replay';
  const showInspector = Boolean(selectedTask && INSPECTOR_VIEWS.has(view) && activeMission);
  return (
    <div className="relative flex h-full flex-col overflow-hidden bg-canvas text-fg">
      {/* Spans the whole window and stays above modals, so a paused agent can't be missed. */}
      <NeedsYouBanner
        open={pausedApprovals}
        all={allApprovals}
        isViewer={isViewer}
        isHost={currentRole === 'host'}
        taskTitle={taskTitle}
        onSelectTask={selectTask}
        notify={notify}
      />

      <div className="relative flex min-h-0 flex-1">
        {/* Mobile sidebar backdrop */}
        {mobileNavOpen && (
          <div
            className="fixed inset-0 z-30 bg-black/45 md:hidden"
            onClick={() => setMobileNavOpen(false)}
            aria-hidden="true"
          />
        )}

        <Sidebar
          open={mobileNavOpen}
          onClose={() => setMobileNavOpen(false)}
          isViewer={isViewer}
          projects={snapshot?.projects ?? []}
          activeProject={activeProject}
          onSelectProject={(id) => {
            setActiveProjectId(id);
            setActiveMissionId(null);
            setSelectedTaskId(null);
          }}
          onOpenProject={() => setShowProjectModal(true)}
          missions={projectMissions}
          activeMissionId={activeMission?.id ?? null}
          onSelectMission={(id) => {
            setActiveMissionId(id);
            setSelectedTaskId(null);
            setMobileNavOpen(false);
            if (view === 'context' || view === 'hooks') setView('mission');
          }}
          onNewMission={() => setShowMissionModal(true)}
          view={view}
          onNavigate={(next) => {
            setMobileNavOpen(false);
            navigate(next);
          }}
          badges={badges}
          conn={conn}
          roomCode={room?.roomCode}
          onAppearance={() => setShowAppearance(true)}
          accountName={onboarding?.account?.name ?? null}
          onLogout={() => {
            setLoginEmail(onboarding?.account?.email ?? '');
            signOut(null);
          }}
          onResumeOnboarding={onboarding?.needsSignup && onboardingSkipped && !isViewer ? resumeOnboarding : null}
        />

        {/* Main */}
        <div className="flex min-w-0 flex-1 flex-col">
          <TopBar
            title={activeProject ? current.label : 'FORGE'}
            mission={missionScoped && activeMission ? { title: activeMission.title, meta: missionStatusMeta(activeMission.status) } : null}
            participants={participants}
            selfId={selfParticipant?.id ?? null}
            followingId={followingId}
            onFollow={followParticipant}
            canStartMission={Boolean(activeProject && !isViewer)}
            onOpenNav={() => setMobileNavOpen(true)}
            onOpenPalette={() => setShowPalette(true)}
            // The shared editor has its own invite, for editing rather than following along.
            onShare={view === 'collab' ? null : () => setShowShareModal(true)}
            onNewMission={() => setShowMissionModal(true)}
          />

          <main className="flex min-h-0 flex-1 overflow-hidden max-md:pb-[calc(52px+env(safe-area-inset-bottom))]">
            <div className={cx('min-w-0 flex-1', !current.bleed && 'px-4 py-5 sm:px-6', fullHeight ? 'flex min-h-0 flex-col overflow-hidden max-md:overflow-y-auto' : 'overflow-y-auto')}>
              <Suspense fallback={<Loading />}>{body}</Suspense>
            </div>
            {showInspector && selectedTask && (
              <TaskInspector
                key={selectedTask.id}
                task={selectedTask}
                mission={activeMission}
                allTasks={boardTasks}
                providers={snapshot?.providers ?? []}
                sessions={missionSessions}
                participants={participants}
                messages={missionMessages}
                liveChecks={liveVerification[selectedTask.id] ?? []}
                isViewer={isViewer}
                report={
                  snapshot?.verifications.find((v) => v.id === selectedTask.latestVerificationId) ??
                  snapshot?.verifications.find((v) => v.taskId === selectedTask.id) ??
                  null
                }
                onClose={() => setSelectedTaskId(null)}
                onEdit={(task) => setEditor({ mode: 'edit', task })}
                onHandoff={(task) => setHandoffState({ task: missionTasks.find((t) => t.id === task.id) ?? task })}
                onNavigate={navigate}
                onSelectTask={setSelectedTaskId}
                notify={notify}
              />
            )}
          </main>
        </div>
      </div>

      <Suspense fallback={null}>
      {showProjectModal && (
        <ProjectModal
          onClose={() => setShowProjectModal(false)}
          onError={(m) => notify('err', m)}
          onOpened={(proj) => {
            setShowProjectModal(false);
            setActiveProjectId(proj.id);
            setActiveMissionId(null);
            setSelectedTaskId(null);
            setView('mission');
            notify('ok', `Opened ${proj.name}.`);
          }}
        />
      )}

      {showMissionModal && activeProject && (
        <MissionModal
          project={activeProject}
          onClose={() => setShowMissionModal(false)}
          onError={(m) => notify('err', m)}
          onCreated={(mission, count) => {
            setShowMissionModal(false);
            openMission(mission, count);
          }}
        />
      )}

      {showShareModal && (
        <ShareRoomModal
          projectId={activeProjectId}
          room={room}
          currentRole={currentRole}
          onClose={() => setShowShareModal(false)}
          onRoomUpdated={(updated) => {
            setRoom(updated);
            setParticipants(updated.participants);
          }}
          notify={notify}
        />
      )}

      {showAppearance && <AppearanceModal onClose={() => setShowAppearance(false)} notify={notify} />}

      {handoffState && activeProject && (
        <HandoffModal
          projectId={activeProject.id}
          task={handoffState.task}
          session={handoffState.session}
          participants={participants}
          sessions={missionSessions}
          selfId={selfParticipant?.id ?? null}
          onClose={() => setHandoffState(null)}
          onCreated={() => {
            setHandoffState(null);
            void refreshCollab(activeProject.id);
          }}
          notify={notify}
        />
      )}

      {editor && activeMission && (
        <TaskEditor
          mission={activeMission}
          task={editor.mode === 'edit' ? missionTasks.find((t) => t.id === editor.task.id) ?? editor.task : null}
          missionTasks={missionTasks}
          providers={snapshot?.providers ?? []}
          onClose={() => setEditor(null)}
          onError={(m) => notify('err', m)}
          onSaved={(task, created) => {
            setEditor(null);
            setSelectedTaskId(task.id);
            notify('ok', created ? `Added "${task.title}".` : 'Task updated.');
            void refresh();
          }}
        />
      )}

      </Suspense>

      <CommandPalette
        open={showPalette}
        onClose={() => setShowPalette(false)}
        hasProject={Boolean(activeProject)}
        hasMission={Boolean(activeMission)}
        canAddTask={canAddTask}
        isViewer={isViewer}
        activeView={view}
        tasks={boardTasks}
        participants={participants}
        selfParticipantId={selfParticipant?.id ?? null}
        followingId={followingId}
        hookPolicies={hookPolicies}
        onNavigate={navigate}
        onSelectTask={selectTask}
        onFollowParticipant={followParticipant}
        onOpenShare={() => setShowShareModal(true)}
        onOpenAppearance={() => setShowAppearance(true)}
        onOpenNewMission={() => setShowMissionModal(true)}
        onOpenNewTask={() => setEditor({ mode: 'add' })}
        onOpenNewProject={() => setShowProjectModal(true)}
        onOpenHandoff={() => setHandoffState({ task: selectedTask ?? missionTasks[0] ?? null })}
        onVerifyAudit={() => {
          setView('hooks');
          void verifyAudit(activeProjectId);
        }}
        onTestApprovalGate={() => {
          setView('hooks');
          void triggerApprovalProbe();
        }}
        onTogglePolicy={(ruleKey, nextEnabled) => {
          void togglePolicyByKey(ruleKey, nextEnabled);
        }}
      />

      {/* Mobile Companion Bar (<768px) */}
      {activeProject && (
        <MobileCompanionBar
          activeTab={MOBILE_TAB[view] ?? null}
          onSelectTab={(next: MobileCompanionTab) => {
            setFollowingId(null);
            const map: Record<MobileCompanionTab, NavView> = {
              mission: 'mission',
              review: activeMission ? 'review' : 'mission',
              collab: 'collab',
              workbench: 'workbench',
              agents: 'agents-auto',
              preview: 'design-browser',
              plugins: 'plugins',
              ssh: 'ssh',
            };
            setView(map[next]);
          }}
          needsYouCount={pausedApprovals.length}
          onJumpToReview={() => {
            setFollowingId(null);
            setView(activeMission ? 'review' : 'mission');
            if (pausedApprovals.length > 0) focusNeedsYou();
          }}
          connectionStatus={conn === 'live' ? 'connected' : conn === 'connecting' ? 'reconnecting' : 'offline'}
          currentUserName={selfParticipant?.displayName ?? auth.displayName ?? 'Host'}
          role={currentRole}
        />
      )}

      {/* Toasts */}
      <div className="pointer-events-none fixed bottom-4 right-4 z-[60] max-md:bottom-20 flex w-[min(360px,calc(100vw-2rem))] flex-col gap-2" aria-live="polite">
        {toasts.map((t) => (
          <div
            key={t.id}
            role={t.kind === 'err' ? 'alert' : 'status'}
            className="pointer-events-auto flex items-start gap-2.5 rounded-md border border-line-strong bg-surface px-3.5 py-2.5 text-[14px] text-fg shadow-pop"
          >
            {t.kind === 'ok' ? (
              <CheckCircle2 className="mt-px h-4 w-4 shrink-0 text-ok" />
            ) : (
              <XCircle className="mt-px h-4 w-4 shrink-0 text-bad" />
            )}
            <span className="flex-1 leading-relaxed">{t.text}</span>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => setToasts((cur) => cur.filter((x) => x.id !== t.id))}
              className="text-fg-faint hover:text-fg"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
};
