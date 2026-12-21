import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { ServerEvent, Task, WorkspaceSnapshot } from '@forge/protocol';
import {
  Activity,
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Cpu,
  FileDiff,
  FolderPlus,
  GitBranch,
  KeyRound,
  LayoutGrid,
  Network,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Square,
  X,
} from 'lucide-react';
import { api, ApiError, captureTokenFromHash, clearStoredToken, setStoredToken } from './lib/api.ts';
import { relativeTime, taskStatusMeta } from './lib/status.ts';
import { TaskGraph } from './components/TaskGraph.tsx';
import { ReviewPanel } from './components/ReviewPanel.tsx';
import { FleetPanel } from './components/FleetPanel.tsx';
import { ContextPanel } from './components/ContextPanel.tsx';

type NavView = 'mission' | 'graph' | 'conflicts' | 'review' | 'fleet' | 'context';

export const App: React.FC = () => {
  const [token, setToken] = useState<string | null>(() => captureTokenFromHash());
  const [tokenDraft, setTokenDraft] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);

  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [activeMissionId, setActiveMissionId] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [view, setView] = useState<NavView>('mission');
  const [liveOutputs, setLiveOutputs] = useState<Record<string, string>>({});
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [showProjectModal, setShowProjectModal] = useState(false);
  const [showMissionModal, setShowMissionModal] = useState(false);
  const [newProjPath, setNewProjPath] = useState('');
  const [newProjName, setNewProjName] = useState('');
  const [newMissionTitle, setNewMissionTitle] = useState('Add rate-limit & bearer token guard');
  const [newMissionObj, setNewMissionObj] = useState('Implement strict rate-limit boundary validation, contract documentation, and regression tests in isolated parallel Git worktrees.');
  const [newMissionCriteria, setNewMissionCriteria] = useState('Strict count < limit boundary enforced\nAll changes pass independent verification\nZero out-of-scope file edits');
  const [maxConcurrent, setMaxConcurrent] = useState(2);
  const [msgDraft, setMsgDraft] = useState('');

  const wsRef = useRef<WebSocket | null>(null);

  const notify = (kind: 'ok' | 'err', text: string) => {
    setToast({ kind, text });
    setTimeout(() => setToast((cur) => (cur?.text === text ? null : cur)), 4500);
  };

  const refresh = async (pid?: string | null) => {
    try {
      const snap = await api.snapshot(pid ?? activeProjectId);
      setSnapshot(snap);
      if (snap.activeProjectId && snap.activeProjectId !== activeProjectId) {
        setActiveProjectId(snap.activeProjectId);
      }
      if (!activeMissionId && snap.missions.length) {
        setActiveMissionId(snap.missions[0]!.id);
      }
      setAuthError(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearStoredToken();
        setToken(null);
        setAuthError('Token rejected or expired. Paste the owner token printed by the FORGE host.');
      } else {
        notify('err', (err as Error).message);
      }
    }
  };

  useEffect(() => {
    if (!token) return;
    void refresh(activeProjectId);
  }, [token, activeProjectId]);

  useEffect(() => {
    if (!token) return;
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${window.location.host}/ws`);
    wsRef.current = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'auth', token }));
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as ServerEvent;
        if (msg.type === 'state-changed') {
          void refresh();
        } else if (msg.type === 'session-output') {
          setLiveOutputs((prev) => ({
            ...prev,
            [msg.sessionId]: ((prev[msg.sessionId] ?? '') + msg.chunk).slice(-24_000),
          }));
        }
      } catch {}
    };
    return () => {
      ws.close();
      wsRef.current = null;
    };
  }, [token]);

  const activeMission = useMemo(
    () => snapshot?.missions.find((m) => m.id === activeMissionId) ?? snapshot?.missions[0] ?? null,
    [snapshot?.missions, activeMissionId],
  );

  const missionTasks = useMemo(
    () => (snapshot?.tasks ?? []).filter((t) => !activeMission || t.missionId === activeMission.id),
    [snapshot?.tasks, activeMission],
  );

  const selectedTask: Task | null = useMemo(
    () => (snapshot?.tasks ?? []).find((t) => t.id === selectedTaskId) ?? null,
    [snapshot?.tasks, selectedTaskId],
  );

  const openConflicts = (snapshot?.conflicts ?? []).filter((c) => c.status === 'open');
  const pendingApprovals = (snapshot?.approvals ?? []).filter((a) => a.status === 'pending');
  const reviewReadyCount = missionTasks.filter((t) => t.status === 'review').length;
  const activeCount = missionTasks.filter((t) => t.status === 'running' || t.status === 'verifying').length;

  const submitToken = (e: React.FormEvent) => {
    e.preventDefault();
    if (!tokenDraft.trim()) return;
    setStoredToken(tokenDraft.trim());
    setToken(tokenDraft.trim());
    setTokenDraft('');
  };

  const handleAddProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newProjPath.trim()) return;
    try {
      const proj = (await api.addProject({ rootPath: newProjPath.trim(), name: newProjName.trim() || undefined })) as { id: string; name: string };
      setActiveProjectId(proj.id);
      setActiveMissionId(null);
      setShowProjectModal(false);
      setNewProjPath('');
      setNewProjName('');
      notify('ok', `Opened project "${proj.name}".`);
      await refresh(proj.id);
    } catch (err) {
      notify('err', (err as Error).message);
    }
  };

  const handleCreateMission = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeProjectId || !newMissionTitle.trim()) return;
    try {
      const res = (await api.createMission({
        projectId: activeProjectId,
        title: newMissionTitle.trim(),
        objective: newMissionObj.trim(),
        acceptanceCriteria: newMissionCriteria.split('\n').map((s) => s.trim()).filter(Boolean),
        maxConcurrent,
        autoPropose: true,
      })) as { mission: { id: string; title: string } };
      setActiveMissionId(res.mission.id);
      setShowMissionModal(false);
      setView('mission');
      notify('ok', `Proposed task graph for "${res.mission.title}". Review and approve to launch.`);
      await refresh(activeProjectId);
    } catch (err) {
      notify('err', (err as Error).message);
    }
  };

  if (!token) {
    return (
      <div className="flex h-full items-center justify-center bg-[#0B0C0E] p-6">
        <form onSubmit={submitToken} className="w-full max-w-md rounded-lg border border-[#22262F] bg-[#111317] p-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded border border-[#E5A445]/40 bg-[#E5A445]/12 text-[#E5A445]">
              <ShieldCheck className="h-4 w-4" />
            </div>
            <div>
              <h1 className="text-base font-semibold tracking-tight text-[#ECEEF2]">FORGE</h1>
              <p className="text-xs text-[#6E7686]">Verified Parallel Development</p>
            </div>
          </div>
          <p className="mt-4 text-xs leading-relaxed text-[#A1A8B6]">
            Open the URL printed by <span className="mono text-[#ECEEF2]">npm start</span> to sign in automatically, or paste the host bearer token below.
          </p>
          {authError && (
            <div className="mt-3 rounded border border-[#E55C65]/30 bg-[#E55C65]/10 px-3 py-2 text-xs text-[#EE838A]">
              {authError}
            </div>
          )}
          <div className="mt-4 flex gap-2">
            <div className="relative flex-1">
              <KeyRound className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[#6E7686]" />
              <input
                type="password"
                value={tokenDraft}
                onChange={(e) => setTokenDraft(e.target.value)}
                placeholder="Paste host token"
                className="w-full rounded border border-[#2D333F] bg-[#0B0C0E] py-2 pl-8 pr-3 mono text-xs text-[#ECEEF2] focus:border-[#E5A445] focus:outline-none"
              />
            </div>
            <button
              type="submit"
              className="rounded bg-[#E5A445] px-4 py-2 text-xs font-semibold text-[#111317] hover:bg-[#EFB359]"
            >
              Connect
            </button>
          </div>
        </form>
      </div>
    );
  }

  const navItems: Array<{ id: NavView; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: 'mission', label: 'Mission Control', icon: <LayoutGrid className="h-4 w-4" />, badge: pendingApprovals.length || undefined },
    { id: 'graph', label: 'Task Graph', icon: <Network className="h-4 w-4" /> },
    { id: 'conflicts', label: 'Conflicts', icon: <ShieldAlert className="h-4 w-4" />, badge: openConflicts.length || undefined },
    { id: 'review', label: 'Verify & Review', icon: <FileDiff className="h-4 w-4" />, badge: reviewReadyCount || undefined },
    { id: 'fleet', label: 'Agent Fleet', icon: <Cpu className="h-4 w-4" />, badge: activeCount || undefined },
    { id: 'context', label: 'Project Context', icon: <BookOpen className="h-4 w-4" /> },
  ];

  const activeProject = snapshot?.projects.find((p) => p.id === activeProjectId) ?? null;

  return (
    <div className="flex h-full overflow-hidden bg-[#0B0C0E] text-[#ECEEF2]">
      {/* Left Navigation Rail */}
      <aside className="flex w-60 shrink-0 flex-col border-r border-[#22262F] bg-[#111317]">
        <div className="flex h-12 items-center justify-between border-b border-[#22262F] px-3.5">
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded border border-[#E5A445]/40 bg-[#E5A445]/12 mono text-xs font-bold text-[#E5A445]">
              F
            </span>
            <span className="text-sm font-semibold tracking-tight">FORGE</span>
          </div>
          <span className="rounded border border-[#2D333F] px-1.5 py-0.5 mono text-[10px] text-[#A1A8B6]">LOCAL</span>
        </div>

        {/* Project Switcher */}
        <div className="border-b border-[#22262F] p-3">
          <div className="mb-1.5 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-[#6E7686]">
            <span>Project</span>
            <button
              type="button"
              onClick={() => setShowProjectModal(true)}
              className="flex items-center gap-1 text-[#A1A8B6] hover:text-[#ECEEF2]"
            >
              <FolderPlus className="h-3 w-3" />
              Open
            </button>
          </div>
          {snapshot?.projects.length ? (
            <select
              value={activeProjectId ?? ''}
              onChange={(e) => {
                setActiveProjectId(e.target.value);
                setActiveMissionId(null);
                setSelectedTaskId(null);
              }}
              className="w-full rounded border border-[#2D333F] bg-[#0B0C0E] px-2 py-1.5 text-xs text-[#ECEEF2] focus:border-[#E5A445] focus:outline-none"
            >
              {snapshot.projects.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          ) : (
            <button
              type="button"
              onClick={() => setShowProjectModal(true)}
              className="w-full rounded border border-dashed border-[#2D333F] px-2.5 py-2 text-xs text-[#A1A8B6] hover:border-[#E5A445] hover:text-[#ECEEF2]"
            >
              + Open Local Git Repo
            </button>
          )}
          {activeProject && (
            <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-[#6E7686]">
              <GitBranch className="h-3 w-3 shrink-0" />
              <span className="truncate mono">{activeProject.defaultBranch}</span>
              <span className="ml-auto text-[10px] text-[#3FB980]">{activeProject.isGitRepo ? 'git' : 'no-git'}</span>
            </div>
          )}
        </div>

        {/* Navigation Links */}
        <nav className="flex-1 space-y-0.5 overflow-y-auto p-2">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setView(item.id)}
              className={`flex w-full items-center justify-between rounded px-2.5 py-2 text-xs font-medium transition-colors ${
                view === item.id
                  ? 'bg-[#1E222A] text-[#ECEEF2]'
                  : 'text-[#A1A8B6] hover:bg-[#171A20] hover:text-[#ECEEF2]'
              }`}
            >
              <span className="flex items-center gap-2">
                <span className={view === item.id ? 'text-[#E5A445]' : 'text-[#6E7686]'}>{item.icon}</span>
                {item.label}
              </span>
              {item.badge !== undefined && (
                <span className={`rounded px-1.5 py-0.5 mono tabular-nums text-[10px] font-semibold ${
                  item.id === 'conflicts'
                    ? 'bg-[#E55C65]/15 text-[#EE838A]'
                    : item.id === 'review'
                      ? 'bg-[#3FB980]/15 text-[#5FD09B]'
                      : 'bg-[#E5A445]/15 text-[#F0BC6B]'
                }`}>
                  {item.badge}
                </span>
              )}
            </button>
          ))}

          {/* Missions list */}
          {snapshot && snapshot.missions.length > 0 && (
            <div className="pt-4">
              <div className="mb-1.5 px-2.5 text-[10px] font-semibold uppercase tracking-wider text-[#6E7686]">
                Missions
              </div>
              {snapshot.missions.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => {
                    setActiveMissionId(m.id);
                    setView('mission');
                  }}
                  className={`mb-0.5 flex w-full items-center justify-between gap-2 rounded px-2.5 py-1.5 text-left text-xs ${
                    activeMission?.id === m.id ? 'bg-[#171A20] text-[#ECEEF2]' : 'text-[#A1A8B6] hover:bg-[#171A20]'
                  }`}
                >
                  <span className="truncate">{m.title}</span>
                  <span className="shrink-0 mono text-[9px] uppercase text-[#6E7686]">
                    {m.status === 'awaiting-approval' ? 'plan' : m.status}
                  </span>
                </button>
              ))}
            </div>
          )}
        </nav>

        <div className="border-t border-[#22262F] p-3 text-[11px] text-[#6E7686]">
          <div className="flex items-center justify-between">
            <span>Verified Parallel Mode</span>
            <span className="h-2 w-2 rounded-full bg-[#3FB980]" />
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Command Header */}
        <header className="flex h-12 shrink-0 items-center justify-between gap-4 border-b border-[#22262F] bg-[#111317] px-4">
          <div className="flex min-w-0 items-center gap-3">
            <h1 className="truncate text-sm font-semibold text-[#ECEEF2]">
              {activeMission ? activeMission.title : 'Mission Control'}
            </h1>
            {activeMission && (
              <span className={`shrink-0 rounded border px-2 py-0.5 mono text-[10px] uppercase font-medium ${
                activeMission.status === 'completed'
                  ? 'border-[#3FB980]/30 bg-[#3FB980]/12 text-[#5FD09B]'
                  : activeMission.status === 'active'
                    ? 'border-[#5AA9E6]/30 bg-[#5AA9E6]/12 text-[#7AC0F2]'
                    : 'border-[#E5A445]/30 bg-[#E5A445]/12 text-[#F0BC6B]'
              }`}>
                {activeMission.status}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => void refresh()}
              className="rounded border border-[#22262F] bg-[#171A20] p-1.5 text-[#A1A8B6] hover:text-[#ECEEF2]"
              aria-label="Refresh state"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
            {activeProject && (
              <button
                type="button"
                onClick={() => setShowMissionModal(true)}
                className="flex items-center gap-1.5 rounded bg-[#E5A445] px-3 py-1.5 text-xs font-semibold text-[#111317] hover:bg-[#EFB359]"
              >
                <Plus className="h-3.5 w-3.5" />
                New Mission
              </button>
            )}
          </div>
        </header>

        {/* Main Workspace Body */}
        <main className="flex min-h-0 flex-1 overflow-hidden">
          <div className="min-w-0 flex-1 overflow-y-auto p-5">
            {!activeProject ? (
              <div className="mx-auto mt-16 max-w-lg rounded-lg border border-[#22262F] bg-[#111317] p-8 text-center">
                <ShieldCheck className="mx-auto h-8 w-8 text-[#E5A445]" />
                <h2 className="mt-3 text-base font-semibold text-[#ECEEF2]">Open a Git repository to start</h2>
                <p className="mt-2 text-xs leading-relaxed text-[#A1A8B6]">
                  FORGE isolates every parallel agent task in its own Git worktree, detects overlapping file ownership, and independently verifies diffs before human merge approval.
                </p>
                <button
                  type="button"
                  onClick={() => setShowProjectModal(true)}
                  className="mt-5 inline-flex items-center gap-2 rounded bg-[#E5A445] px-4 py-2 text-xs font-semibold text-[#111317] hover:bg-[#EFB359]"
                >
                  <FolderPlus className="h-4 w-4" />
                  Open Local Project
                </button>
              </div>
            ) : view === 'mission' ? (
              <div className="space-y-5">
                {/* Summary Strip */}
                <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                  <div className="rounded-md border border-[#22262F] bg-[#111317] px-3.5 py-3">
                    <div className="text-[11px] text-[#6E7686]">Total Tasks</div>
                    <div className="mt-1 mono tabular-nums text-xl font-semibold text-[#ECEEF2]">{missionTasks.length}</div>
                  </div>
                  <div className="rounded-md border border-[#22262F] bg-[#111317] px-3.5 py-3">
                    <div className="text-[11px] text-[#6E7686]">Active Worktrees</div>
                    <div className="mt-1 mono tabular-nums text-xl font-semibold text-[#5AA9E6]">{activeCount}</div>
                  </div>
                  <div className="rounded-md border border-[#22262F] bg-[#111317] px-3.5 py-3">
                    <div className="text-[11px] text-[#6E7686]">Open Conflicts</div>
                    <div className={`mt-1 mono tabular-nums text-xl font-semibold ${openConflicts.length ? 'text-[#E55C65]' : 'text-[#ECEEF2]'}`}>
                      {openConflicts.length}
                    </div>
                  </div>
                  <div className="rounded-md border border-[#22262F] bg-[#111317] px-3.5 py-3">
                    <div className="text-[11px] text-[#6E7686]">Verified · Review</div>
                    <div className="mt-1 mono tabular-nums text-xl font-semibold text-[#3FB980]">{reviewReadyCount}</div>
                  </div>
                </div>

                {/* Human Plan Approval Gate */}
                {activeMission?.status === 'awaiting-approval' && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[#E5A445]/40 bg-[#E5A445]/8 p-4">
                    <div>
                      <h3 className="text-sm font-semibold text-[#F0BC6B]">Plan awaiting your approval</h3>
                      <p className="mt-0.5 text-xs text-[#C4CAD6]">
                        Review the proposed task DAG, file ownership scopes, and assigned agents below. Nothing executes until you approve.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        api.approveMission(activeMission.id, 'Approved via Mission Control')
                          .then(() => notify('ok', 'Mission approved — isolated worktrees and agents launching.'))
                          .catch((err) => notify('err', err.message))
                      }
                      className="flex items-center gap-1.5 rounded bg-[#E5A445] px-4 py-2 text-xs font-semibold text-[#111317] hover:bg-[#EFB359]"
                    >
                      <Play className="h-3.5 w-3.5" />
                      Approve Plan & Launch Agents
                    </button>
                  </div>
                )}

                {/* Task Board Table */}
                {!activeMission ? (
                  <div className="flex h-52 flex-col items-center justify-center gap-3 rounded-md border border-dashed border-[#2D333F] text-sm text-[#A1A8B6]">
                    <span>No missions created for {activeProject.name} yet.</span>
                    <button
                      type="button"
                      onClick={() => setShowMissionModal(true)}
                      className="rounded bg-[#E5A445] px-3.5 py-1.5 text-xs font-semibold text-[#111317]"
                    >
                      Create First Mission
                    </button>
                  </div>
                ) : (
                  <div className="overflow-hidden rounded-md border border-[#22262F] bg-[#111317]">
                    <div className="flex items-center justify-between border-b border-[#22262F] px-4 py-2.5">
                      <span className="text-xs font-semibold uppercase tracking-wider text-[#A1A8B6]">
                        Mission Tasks
                      </span>
                      <span className="text-[11px] text-[#6E7686]">{activeMission.objective}</span>
                    </div>
                    <div className="divide-y divide-[#22262F]">
                      {missionTasks.map((t) => {
                        const meta = taskStatusMeta(t.status);
                        const isSel = selectedTaskId === t.id;
                        return (
                          <button
                            key={t.id}
                            type="button"
                            onClick={() => setSelectedTaskId(t.id)}
                            className={`flex w-full items-center justify-between gap-4 px-4 py-3 text-left transition-colors ${
                              isSel ? 'bg-[#171A20]' : 'hover:bg-[#15181E]'
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <span className={`h-2 w-2 shrink-0 rounded-full ${meta.dot}`} />
                                <span className="truncate text-sm font-medium text-[#ECEEF2]">{t.title}</span>
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[#6E7686]">
                                <span className="mono">{t.ownedPaths.join(', ') || 'unscoped'}</span>
                                {t.branchName && <span className="mono text-[#A1A8B6]">· {t.branchName}</span>}
                                {t.dependsOn.length > 0 && <span>· {t.dependsOn.length} dep(s)</span>}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-3">
                              <span className="mono text-[11px] text-[#A1A8B6]">{t.providerId}</span>
                              <span className={`rounded border px-2 py-0.5 text-[11px] font-medium ${meta.badge}`}>
                                {meta.label}
                              </span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Recent Activity Feed */}
                <div className="rounded-md border border-[#22262F] bg-[#111317]">
                  <div className="flex items-center gap-2 border-b border-[#22262F] px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-[#A1A8B6]">
                    <Activity className="h-3.5 w-3.5" />
                    Agent & Verification Activity
                  </div>
                  <div className="max-h-56 divide-y divide-[#22262F] overflow-y-auto">
                    {(snapshot?.messages ?? []).slice(-12).reverse().map((m) => (
                      <div key={m.id} className="px-4 py-2.5 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-[#ECEEF2]">
                            {m.fromName}{' '}
                            <span className="mono text-[10px] uppercase text-[#E5A445]">[{m.kind}]</span>
                          </span>
                          <span className="text-[10px] text-[#6E7686]">{relativeTime(m.createdAt)}</span>
                        </div>
                        <p className="mt-1 text-[#A1A8B6]">{m.body}</p>
                      </div>
                    ))}
                    {!(snapshot?.messages.length) && (
                      <div className="px-4 py-6 text-center text-xs text-[#6E7686]">
                        Activity from agents and the independent verifier will stream here live.
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ) : view === 'graph' ? (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-[#ECEEF2]">Task Dependency & Ownership Graph</h2>
                  <span className="text-xs text-[#6E7686]">Click any node to inspect or edit scope</span>
                </div>
                <TaskGraph
                  tasks={missionTasks}
                  conflicts={snapshot?.conflicts ?? []}
                  selectedTaskId={selectedTaskId}
                  onSelectTask={(id) => setSelectedTaskId(id)}
                />
              </div>
            ) : view === 'conflicts' ? (
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-[#ECEEF2]">Conflict-Aware Coordination</h2>
                  <button
                    type="button"
                    onClick={() => api.scanConflicts(activeProject.id).then(() => notify('ok', 'Conflict scan completed.')).catch((e) => notify('err', e.message))}
                    className="flex items-center gap-1.5 rounded border border-[#2D333F] bg-[#171A20] px-3 py-1.5 text-xs text-[#ECEEF2] hover:bg-[#1E222A]"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Re-scan Worktrees
                  </button>
                </div>
                {openConflicts.length ? (
                  <div className="space-y-3">
                    {openConflicts.map((c) => (
                      <div key={c.id} className="rounded-md border border-[#E55C65]/40 bg-[#141216] p-4">
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex items-center gap-2">
                            <AlertTriangle className="h-4 w-4 text-[#E55C65]" />
                            <span className="mono text-[11px] uppercase font-semibold text-[#EE838A]">
                              {c.kind} · {c.severity}
                            </span>
                          </div>
                        </div>
                        <p className="mt-2 text-xs font-medium text-[#ECEEF2]">{c.summary}</p>
                        <p className="mt-1 text-xs text-[#A1A8B6]">{c.suggestion}</p>
                        <div className="mt-3 flex flex-wrap gap-2">
                          {c.taskIds.length >= 2 && (
                            <button
                              type="button"
                              onClick={() =>
                                api.resolveConflict(c.id, { action: 'serialize', primaryTaskId: c.taskIds[0], secondaryTaskId: c.taskIds[1] })
                                  .then(() => notify('ok', 'Tasks serialized via dependency.'))
                                  .catch((e) => notify('err', e.message))
                              }
                              className="rounded bg-[#E5A445] px-3 py-1.5 text-xs font-semibold text-[#111317]"
                            >
                              Serialize Tasks
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              api.resolveConflict(c.id, { action: 'dismiss', note: 'Acknowledged by human' })
                                .then(() => notify('ok', 'Conflict acknowledged.'))
                                .catch((e) => notify('err', e.message))
                            }
                            className="rounded border border-[#2D333F] px-3 py-1.5 text-xs text-[#A1A8B6] hover:bg-[#171A20]"
                          >
                            Dismiss
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="flex h-48 flex-col items-center justify-center gap-2 rounded-md border border-dashed border-[#2D333F] text-sm text-[#3FB980]">
                    <CheckCircle2 className="h-5 w-5" />
                    <span className="text-[#A1A8B6]">No active file ownership or live diff conflicts detected.</span>
                  </div>
                )}
              </div>
            ) : view === 'review' ? (
              <ReviewPanel
                tasks={missionTasks}
                verifications={snapshot?.verifications ?? []}
                selectedTaskId={selectedTaskId}
                onSelectTask={setSelectedTaskId}
                onMerged={(m) => notify('ok', m)}
                onError={(m) => notify('err', m)}
              />
            ) : view === 'fleet' ? (
              <FleetPanel
                providers={snapshot?.providers ?? []}
                sessions={snapshot?.sessions ?? []}
                liveOutputs={liveOutputs}
                onError={(m) => notify('err', m)}
              />
            ) : (
              <ContextPanel
                projectId={activeProject.id}
                entries={snapshot?.context ?? []}
                onNotify={(m) => notify('ok', m)}
                onError={(m) => notify('err', m)}
              />
            )}
          </div>

          {/* Right Task Inspector */}
          {selectedTask && (
            <aside className="flex w-80 shrink-0 flex-col border-l border-[#22262F] bg-[#111317]">
              <div className="flex h-12 items-center justify-between border-b border-[#22262F] px-4">
                <span className="mono text-[11px] uppercase tracking-wider text-[#A1A8B6]">
                  Task {selectedTask.id.slice(0, 8)}
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedTaskId(null)}
                  className="rounded p-1 text-[#6E7686] hover:bg-[#1E222A] hover:text-[#ECEEF2]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
                <div>
                  <h3 className="text-sm font-semibold text-[#ECEEF2]">{selectedTask.title}</h3>
                  <p className="mt-1.5 leading-relaxed text-[#A1A8B6]">{selectedTask.description}</p>
                </div>

                <div className="grid grid-cols-2 gap-2 rounded border border-[#22262F] bg-[#0B0C0E] p-2.5">
                  <div>
                    <div className="text-[10px] text-[#6E7686]">Status</div>
                    <div className="mt-0.5 font-medium text-[#ECEEF2]">{taskStatusMeta(selectedTask.status).label}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-[#6E7686]">Attempts</div>
                    <div className="mt-0.5 mono tabular-nums text-[#ECEEF2]">
                      {selectedTask.attempts} / {selectedTask.maxAttempts}
                    </div>
                  </div>
                  <div className="col-span-2">
                    <div className="text-[10px] text-[#6E7686]">Provider</div>
                    <select
                      value={selectedTask.providerId}
                      disabled={selectedTask.status === 'running' || selectedTask.status === 'done'}
                      onChange={(e) =>
                        api.updateTask(selectedTask.id, { providerId: e.target.value })
                          .then(() => notify('ok', 'Provider updated.'))
                          .catch((err) => notify('err', err.message))
                      }
                      className="mt-1 w-full rounded border border-[#2D333F] bg-[#111317] px-2 py-1 text-xs text-[#ECEEF2]"
                    >
                      {(snapshot?.providers ?? []).map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} {!p.installed ? '(not installed)' : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div>
                  <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[#6E7686]">
                    Owned File Scope
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {selectedTask.ownedPaths.map((p) => (
                      <span key={p} className="rounded border border-[#2D333F] bg-[#171A20] px-2 py-0.5 mono text-[11px] text-[#ECEEF2]">
                        {p}
                      </span>
                    ))}
                  </div>
                </div>

                {selectedTask.error && (
                  <div className="rounded border border-[#E55C65]/30 bg-[#E55C65]/10 p-2.5 text-[#EE838A]">
                    {selectedTask.error}
                  </div>
                )}

                <div className="flex flex-wrap gap-2">
                  {selectedTask.worktreeName && (
                    <button
                      type="button"
                      onClick={() => setView('review')}
                      className="flex flex-1 items-center justify-center gap-1 rounded bg-[#E5A445] px-2.5 py-1.5 font-semibold text-[#111317]"
                    >
                      <FileDiff className="h-3.5 w-3.5" />
                      Diff & Verify
                    </button>
                  )}
                  {(selectedTask.status === 'failed' || selectedTask.status === 'blocked' || selectedTask.status === 'cancelled') && (
                    <button
                      type="button"
                      onClick={() => api.retryTask(selectedTask.id).catch((e) => notify('err', e.message))}
                      className="flex items-center gap-1 rounded border border-[#2D333F] bg-[#171A20] px-2.5 py-1.5 text-[#ECEEF2]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      Retry
                    </button>
                  )}
                  {selectedTask.status === 'running' && (
                    <button
                      type="button"
                      onClick={() => api.stopTask(selectedTask.id).catch((e) => notify('err', e.message))}
                      className="flex items-center gap-1 rounded border border-[#E55C65]/40 bg-[#E55C65]/10 px-2.5 py-1.5 text-[#EE838A]"
                    >
                      <Square className="h-3 w-3" />
                      Stop
                    </button>
                  )}
                </div>

                {/* Message composer */}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!msgDraft.trim() || !activeProject) return;
                    api.sendMessage({
                      projectId: activeProject.id,
                      missionId: selectedTask.missionId,
                      taskId: selectedTask.id,
                      toTarget: selectedTask.sessionId ?? selectedTask.id,
                      kind: 'message',
                      body: msgDraft.trim(),
                    })
                      .then(() => {
                        setMsgDraft('');
                        notify('ok', 'Message posted to task feed.');
                      })
                      .catch((err) => notify('err', err.message));
                  }}
                  className="pt-2 border-t border-[#22262F]"
                >
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-[#6E7686]">
                    Send Guidance to Task
                  </label>
                  <div className="flex gap-1.5">
                    <input
                      value={msgDraft}
                      onChange={(e) => setMsgDraft(e.target.value)}
                      placeholder="Message agent..."
                      className="flex-1 rounded border border-[#2D333F] bg-[#0B0C0E] px-2 py-1.5 text-xs text-[#ECEEF2] focus:border-[#E5A445] focus:outline-none"
                    />
                    <button
                      type="submit"
                      className="rounded bg-[#1E222A] px-2.5 text-[#ECEEF2] hover:bg-[#2D333F]"
                      aria-label="Send"
                    >
                      <Send className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </form>
              </div>
            </aside>
          )}
        </main>
      </div>

      {/* Add Project Modal */}
      {showProjectModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4">
          <form onSubmit={handleAddProject} className="w-full max-w-md rounded-lg border border-[#2D333F] bg-[#111317] p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-[#ECEEF2]">Open Local Project</h2>
              <button type="button" onClick={() => setShowProjectModal(false)} className="text-[#6E7686] hover:text-[#ECEEF2]">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div>
              <label className="mb-1 block text-xs text-[#A1A8B6]">Absolute path to Git repository</label>
              <input
                value={newProjPath}
                onChange={(e) => setNewProjPath(e.target.value)}
                placeholder="C:\path\to\repo"
                className="w-full rounded border border-[#2D333F] bg-[#0B0C0E] px-3 py-2 mono text-xs text-[#ECEEF2] focus:border-[#E5A445] focus:outline-none"
                required
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-[#A1A8B6]">Display name (optional)</label>
              <input
                value={newProjName}
                onChange={(e) => setNewProjName(e.target.value)}
                placeholder="forge-demo-app"
                className="w-full rounded border border-[#2D333F] bg-[#0B0C0E] px-3 py-2 text-xs text-[#ECEEF2] focus:border-[#E5A445] focus:outline-none"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowProjectModal(false)} className="rounded border border-[#2D333F] px-3 py-1.5 text-xs text-[#A1A8B6]">
                Cancel
              </button>
              <button type="submit" className="rounded bg-[#E5A445] px-4 py-1.5 text-xs font-semibold text-[#111317]">
                Open Project
              </button>
            </div>
          </form>
        </div>
      )}

      {/* New Mission Modal */}
      {showMissionModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4">
          <form onSubmit={handleCreateMission} className="w-full max-w-lg rounded-lg border border-[#2D333F] bg-[#111317] p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-[#ECEEF2]">Create Mission</h2>
              <button type="button" onClick={() => setShowMissionModal(false)} className="text-[#6E7686] hover:text-[#ECEEF2]">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div>
              <label className="mb-1 block text-xs text-[#A1A8B6]">Mission Title</label>
              <input
                value={newMissionTitle}
                onChange={(e) => setNewMissionTitle(e.target.value)}
                className="w-full rounded border border-[#2D333F] bg-[#0B0C0E] px-3 py-2 text-xs text-[#ECEEF2] focus:border-[#E5A445] focus:outline-none"
                required
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-[#A1A8B6]">Objective</label>
              <textarea
                value={newMissionObj}
                onChange={(e) => setNewMissionObj(e.target.value)}
                rows={3}
                className="w-full rounded border border-[#2D333F] bg-[#0B0C0E] px-3 py-2 text-xs text-[#ECEEF2] focus:border-[#E5A445] focus:outline-none"
                required
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-[#A1A8B6]">Acceptance Criteria (one per line)</label>
              <textarea
                value={newMissionCriteria}
                onChange={(e) => setNewMissionCriteria(e.target.value)}
                rows={3}
                className="w-full rounded border border-[#2D333F] bg-[#0B0C0E] px-3 py-2 text-xs text-[#ECEEF2] focus:border-[#E5A445] focus:outline-none"
              />
            </div>
            <div className="flex items-center justify-between">
              <label className="text-xs text-[#A1A8B6]">Max parallel agents</label>
              <input
                type="number"
                min={1}
                max={6}
                value={maxConcurrent}
                onChange={(e) => setMaxConcurrent(Number(e.target.value))}
                className="w-20 rounded border border-[#2D333F] bg-[#0B0C0E] px-2.5 py-1.5 mono text-xs text-[#ECEEF2]"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowMissionModal(false)} className="rounded border border-[#2D333F] px-3 py-1.5 text-xs text-[#A1A8B6]">
                Cancel
              </button>
              <button type="submit" className="rounded bg-[#E5A445] px-4 py-1.5 text-xs font-semibold text-[#111317]">
                Propose Task Graph
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Toast Notification */}
      {toast && (
        <div className={`fixed bottom-4 right-4 z-50 rounded-md border px-4 py-2.5 text-xs font-medium shadow-lg ${
          toast.kind === 'ok'
            ? 'border-[#3FB980]/40 bg-[#112119] text-[#8EE6B8]'
            : 'border-[#E55C65]/40 bg-[#231214] text-[#F39EA4]'
        }`}>
          {toast.text}
        </div>
      )}
    </div>
  );
};
